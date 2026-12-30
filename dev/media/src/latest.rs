// One pending picture and a short audio burst on each end. A picture may span
// many packets, but a lost fragment can never hold up a newer frame or audio.
use super::{Connection, Result, PACKET, PAYLOAD, SETUP};
use std::{
    io::{self, Write},
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};
use tokio::{sync::Notify, time::timeout};
const LIMIT: usize = 64 * PAYLOAD;
const HEADER: usize = 13;
const AUDIO: usize = 1;

struct Unit {
    lane: usize,
    seq: u64,
    data: Vec<u8>,
    born: Instant,
}
#[derive(Default)]
struct Slots {
    video: Option<Unit>,
    audio: std::collections::VecDeque<Unit>,
    dropped: u64,
    done: bool,
    failed: bool,
}
impl Slots {
    fn put(&mut self, v: Unit) {
        // Two consecutive 20ms Opus packets are often in a single pipe read.
        // Never wait to fill a buffer. Replace the oldest on overrun.
        if v.lane == AUDIO {
            if self.audio.len() >= 2 {
                self.audio.pop_front();
                self.dropped += 1;
            }
            self.audio.push_back(v);
        } else if self.video.replace(v).is_some() {
            self.dropped += 1
        }
    }
    fn take(&mut self) -> Option<Unit> {
        while let Some(v) = self.audio.pop_front().or_else(|| self.video.take()) {
            if v.born.elapsed() <= Duration::from_millis(if v.lane == AUDIO { 40 } else { 65 }) {
                return Some(v);
            }
            self.dropped += 1;
        }
        None
    }
}

#[derive(Default)]
struct Pipe {
    slots: Mutex<Slots>,
    ready: Notify,
    wake: Condvar,
}
impl Pipe {
    fn push(&self, v: Unit) {
        self.slots.lock().unwrap().put(v);
        self.ready.notify_one();
        self.wake.notify_one();
    }
    fn close(&self, failed: bool) {
        let mut q = self.slots.lock().unwrap();
        q.done = true;
        q.failed |= failed;
        self.ready.notify_one();
        self.wake.notify_one();
    }
}

// FFmpeg MPEG-TS profile: video PID 256, audio PID 257. Each PES has
// an explicit length. Preserve PAT/PMT headers with the next media unit.
#[derive(Default)]
struct Parser {
    prefix: Vec<u8>,
    partial: [Option<(Unit, usize)>; 2],
    seq: u64,
}
impl Parser {
    fn packet(&mut self, p: &[u8]) -> Result<Option<Unit>> {
        let pid = u16::from_be_bytes([p[1] & 31, p[2]]);
        if pid != 256 && pid != 257 {
            if matches!(pid, 0 | 17 | 4096) {
                if self.prefix.len() >= 8 * PACKET {
                    return Err("unexpected MPEG-TS headers".into());
                }
                self.prefix.extend_from_slice(p);
            }
            return Ok(None);
        }
        if p[3] & 16 == 0 {
            return Ok(None);
        }
        let lane = (pid - 256) as usize;
        let offset = if p[3] & 32 == 0 { 4 } else { 5 + p[4] as usize };
        if offset >= PACKET {
            return Err("bad TS payload".into());
        }
        let payload = &p[offset..];
        if p[1] & 64 != 0 {
            if payload.len() < 6 || payload[..3] != [0, 0, 1] {
                return Err("expected PES".into());
            }
            let size = u16::from_be_bytes([payload[4], payload[5]]) as usize;
            if size == 0 {
                return Err("set -omit_video_pes_length 0 and limit encoded frame size".into());
            }
            if lane == 0 && (offset < 6 || p[5] & 64 == 0) {
                return Err("latest video requires independent frames (-g 1)".into());
            }
            self.seq += 1;
            let unit = Unit {
                lane,
                seq: self.seq,
                data: std::mem::take(&mut self.prefix),
                born: Instant::now(),
            };
            self.partial[lane] = Some((unit, size + 6));
        }
        let Some((unit, left)) = &mut self.partial[lane] else {
            return Ok(None);
        };
        if unit.data.len() + PACKET > LIMIT || payload.len() > *left {
            return Err("oversized TS unit".into());
        }
        unit.data.extend_from_slice(p);
        *left -= payload.len();
        if *left == 0 {
            return Ok(self.partial[lane].take().map(|x| x.0));
        }
        Ok(None)
    }
}

fn read_source(pipe: &Pipe) -> Result<()> {
    let mut parser = Parser::default();
    let mut error = None;
    super::ingest(io::stdin().lock(), |v| {
        for p in v[super::HEADER..].chunks_exact(PACKET) {
            match parser.packet(p) {
                Ok(Some(unit)) => pipe.push(unit),
                Ok(None) => (),
                Err(e) => {
                    error = Some(e);
                    return false;
                }
            }
        }
        true
    })?;
    if let Some(e) = error {
        return Err(e);
    }
    if parser.seq == 0 || parser.partial.iter().any(Option::is_some) {
        return Err("empty or truncated source".into());
    }
    Ok(())
}

fn fragment(unit: &Unit, index: usize, body: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(HEADER + body.len());
    v.push(unit.lane as u8);
    v.extend_from_slice(&unit.seq.to_be_bytes());
    v.extend_from_slice(&(unit.data.len() as u32).to_be_bytes());
    v[9] = index as u8; // upper byte, remaining 24 bits encode length
    v.extend_from_slice(body);
    v
}
struct Assembly {
    unit: Unit,
    mask: u64,
}
#[derive(Default)]
struct Track {
    seq: u64,
    frame: Option<Assembly>,
    skipped: u64,
}
impl Track {
    fn accept(&mut self, v: &[u8]) -> Result<Option<Unit>> {
        if v.len() <= HEADER || v[0] > 1 {
            return Err("bad latest packet".into());
        }
        let seq = u64::from_be_bytes(v[1..9].try_into()?);
        let index = v[9] as usize;
        let len = u32::from_be_bytes([0, v[10], v[11], v[12]]) as usize;
        let start = index * PAYLOAD;
        if len > LIMIT
            || !len.is_multiple_of(PACKET)
            || start >= len
            || v.len() != HEADER + PAYLOAD.min(len - start)
            || !super::valid(&v[HEADER..])
        {
            return Err("bad fragment length".into());
        }
        if seq < self.seq || (seq == self.seq && self.frame.is_none()) {
            return Ok(None);
        }
        if seq > self.seq {
            if self.frame.is_some() {
                self.skipped += 1
            }
            self.seq = seq;
            self.frame = Some(Assembly {
                unit: Unit {
                    lane: v[0] as usize,
                    seq,
                    data: vec![0; len],
                    born: Instant::now(),
                },
                mask: 0,
            });
        }
        let f = self.frame.as_mut().ok_or("missing assembly")?;
        if f.unit.data.len() != len {
            return Err("changing frame size".into());
        }
        f.unit.data[start..start + v.len() - HEADER].copy_from_slice(&v[HEADER..]);
        f.mask |= 1u64 << index;
        if f.mask.count_ones() as usize == len.div_ceil(PAYLOAD) {
            return Ok(self.frame.take().map(|f| f.unit));
        }
        Ok(None)
    }
}

pub async fn send(c: &Connection) -> Result<()> {
    let (mut tx, mut rx) = timeout(SETUP, c.accept_bi()).await??;
    let mut ready = [0u8];
    timeout(SETUP, rx.read_exact(&mut ready)).await??;
    if ready != [1] {
        return Err("invalid ready".into());
    }
    let pipe = Arc::new(Pipe::default());
    let input = pipe.clone();
    std::thread::spawn(move || {
        let result = read_source(&input);
        if let Err(ref e) = result {
            eprintln!("Media input: {e}")
        }
        input.close(result.is_err());
    });
    let mut sent = [0u64; 2];
    let mut bytes = 0;
    let mut datagrams = 0;
    loop {
        let unit = {
            let mut q = pipe.slots.lock().unwrap();
            if q.failed {
                return Err("invalid live input".into());
            }
            let unit = q.take();
            if unit.is_none() && q.done {
                break;
            }
            unit
        };
        if let Some(unit) = unit {
            for (i, b) in unit.data.chunks(PAYLOAD).enumerate() {
                // Quinn evicts old queued datagrams under congestion. Never
                // await capacity, retransmit a frame or wait for a gap.
                c.send_datagram(fragment(&unit, i, b).into())?;
                datagrams += 1;
            }
            sent[unit.lane] += 1;
            bytes += unit.data.len();
            tokio::task::yield_now().await;
        } else {
            tokio::select! {_=pipe.ready.notified()=>(),_=c.closed()=>return Err("receiver disconnected".into())}
        }
    }
    // Grace only at EOF. No receipts or pacing waits in the live loop.
    tx.write_all(&[0]).await?;
    tx.finish()?;
    timeout(SETUP, tx.stopped()).await??;
    tokio::time::sleep(Duration::from_millis(75)).await;
    eprintln!(
        "LATEST bytes={bytes} datagrams={datagrams} video={} audio={} superseded={} rtt_us={}",
        sent[0],
        sent[1],
        pipe.slots.lock().unwrap().dropped,
        c.rtt().as_micros()
    );
    Ok(())
}

fn output(pipe: &Pipe) -> io::Result<[usize; 2]> {
    let mut out = io::stdout().lock();
    let mut written = [0; 2];
    loop {
        let mut q = pipe.slots.lock().unwrap();
        if let Some(unit) = q.take() {
            drop(q);
            out.write_all(&unit.data)?;
            out.flush()?;
            written[unit.lane] += 1;
        } else if q.done {
            return Ok(written);
        } else {
            drop(pipe.wake.wait(q).unwrap())
        }
    }
}
pub async fn receive(c: &Connection) -> Result<()> {
    let (mut tx, mut rx) = c.open_bi().await?;
    tx.write_all(&[1]).await?;
    let pipe = Arc::new(Pipe::default());
    let writer = pipe.clone();
    let thread = std::thread::spawn(move || {
        let result = output(&writer);
        writer.close(result.is_err());
        result
    });
    let mut tracks = [Track::default(), Track::default()];
    let mut end = None;
    let mut eof = [0u8];
    let finish = rx.read_exact(&mut eof);
    tokio::pin!(finish);
    loop {
        tokio::select! {
            result=&mut finish, if end.is_none()=>{result?;end=Some(tokio::time::Instant::now()+Duration::from_millis(50));}
            _=tokio::time::sleep_until(end.unwrap_or_else(tokio::time::Instant::now)), if end.is_some()=>break,
            data=c.read_datagram()=>{
                let data=data?;
                let lane=*data.first().ok_or("empty datagram")? as usize;
                let track=tracks.get_mut(lane).ok_or("bad lane")?;
                if let Some(unit)=track.accept(&data)?{pipe.push(unit)}
            }
            _=pipe.ready.notified()=>if pipe.slots.lock().unwrap().failed{return Err("output closed".into())}
        }
    }
    pipe.close(false);
    let counts = thread.join().map_err(|_| "writer thread")??;
    let skipped = tracks
        .iter()
        .map(|t| t.skipped + u64::from(t.frame.is_some()))
        .sum::<u64>();
    eprintln!(
        "PLAYED video={} audio={} incomplete={skipped} superseded={}",
        counts[0],
        counts[1],
        pipe.slots.lock().unwrap().dropped
    );
    if counts == [0, 0] {
        return Err("no complete units".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn unit(lane: usize, seq: u64) -> Unit {
        Unit {
            lane,
            seq,
            data: vec![0x47; 2 * PAYLOAD],
            born: Instant::now(),
        }
    }
    #[test]
    fn stale_pictures_and_audio_do_not_build_up() {
        let mut slots = Slots::default();
        for seq in 1..=1000 {
            slots.put(unit(0, seq));
            slots.put(unit(AUDIO, seq));
        }
        assert_eq!(slots.take().unwrap().seq, 999);
        assert_eq!(slots.take().unwrap().seq, 1000);
        let latest = slots.take().unwrap();
        assert_eq!((latest.lane, latest.seq), (0, 1000));
        assert_eq!(slots.dropped, 1997);
        let mut expired = unit(AUDIO, 1001);
        expired.born -= Duration::from_millis(80);
        slots.put(expired);
        assert!(slots.take().is_none());
    }
    #[test]
    fn newer_picture_discards_a_gap_and_late_fragments() {
        let mut track = Track::default();
        let old = unit(0, 1);
        let new = unit(0, 2);
        let pkt = |frame: &Unit, index| {
            fragment(
                frame,
                index,
                &frame.data[index * PAYLOAD..(index + 1) * PAYLOAD],
            )
        };
        assert!(track.accept(&pkt(&old, 0)).unwrap().is_none());
        assert!(track.accept(&pkt(&new, 1)).unwrap().is_none());
        assert!(track.accept(&pkt(&old, 1)).unwrap().is_none());
        assert_eq!(track.accept(&pkt(&new, 0)).unwrap().unwrap().seq, 2);
        assert!(track.accept(&pkt(&new, 1)).unwrap().is_none());
        assert_eq!(track.skipped, 1);
        let mut bad = pkt(&new, 0);
        bad[9] = 64;
        assert!(track.accept(&bad).is_err());
    }
}
