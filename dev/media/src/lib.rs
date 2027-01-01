// Optional QUIC adapter. Blood pins the rendezvous peer and transports the
// ephemeral certificates. No PEM files or long-term private keys cross this ABI.
mod latest;
mod repair;
use quinn::{
    crypto::rustls::{QuicClientConfig, QuicServerConfig},
    Connection, Endpoint,
};
use rustls::pki_types::{CertificateDer, PrivatePkcs8KeyDer};
use std::{
    collections::BTreeMap,
    io::{self, Read, Write},
    net::{Ipv4Addr, SocketAddr, ToSocketAddrs, UdpSocket},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tokio::time::{sleep_until, timeout};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
const ALPN: &[u8] = b"portal-ts/2";
const NAME: &str = "portal.invalid";
const SETUP: Duration = Duration::from_secs(12);
const GAP: Duration = Duration::from_millis(45);
const PACKET: usize = 188;
const PAYLOAD: usize = 6 * PACKET;
const HEADER: usize = 8;
pub struct Offer {
    socket: UdpSocket,
    ext_port: u16,
    cert: CertificateDer<'static>,
    key: PrivatePkcs8KeyDer<'static>,
}

fn stun_mapped_port(socket: &UdpSocket) -> Option<u16> {
    let server = ("stun.l.google.com", 19302)
        .to_socket_addrs()
        .ok()?
        .find(|a| a.is_ipv4())?;
    let mut req = [0u8; 20];
    req[0] = 0x00;
    req[1] = 0x01; // Binding Request
    req[4..8].copy_from_slice(&[0x21, 0x12, 0xA4, 0x42]); // RFC 5389 magic cookie
    req[8..20].copy_from_slice(b"PORTALMEDIA1");
    let _ = socket.set_nonblocking(false);
    let _ = socket.set_read_timeout(Some(Duration::from_millis(350)));
    let mut mapped = None;
    let mut buf = [0u8; 256];
    for _ in 0..2 {
        if socket.send_to(&req, server).is_err() {
            break;
        }
        let Ok((n, _)) = socket.recv_from(&mut buf) else {
            continue;
        };
        if n < 20 || buf[0] != 0x01 || buf[1] != 0x01 || &buf[8..20] != &req[8..20] {
            continue;
        }
        let mut at = 20usize;
        while at + 4 <= n {
            let kind = u16::from_be_bytes([buf[at], buf[at + 1]]);
            let len = u16::from_be_bytes([buf[at + 2], buf[at + 3]]) as usize;
            at += 4;
            if at + len > n {
                break;
            }
            if kind == 0x0020 && len >= 8 && buf[at + 1] == 0x01 {
                let xport = u16::from_be_bytes([buf[at + 2], buf[at + 3]]);
                mapped = Some(xport ^ 0x2112);
                break;
            }
            if kind == 0x0001 && len >= 8 && buf[at + 1] == 0x01 {
                mapped = Some(u16::from_be_bytes([buf[at + 2], buf[at + 3]]));
            }
            at += (len + 3) & !3;
        }
        if mapped.is_some() {
            break;
        }
    }
    let _ = socket.set_read_timeout(None);
    let _ = socket.set_nonblocking(true);
    mapped
}

impl Offer {
    fn new() -> Result<Self> {
        let pair = rcgen::generate_simple_self_signed(vec![NAME.to_string()])?;
        let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))?;
        let local_port = socket.local_addr()?.port();
        let ext_port = stun_mapped_port(&socket).unwrap_or(local_port);
        socket.set_nonblocking(true)?;
        Ok(Self {
            socket,
            ext_port,
            cert: pair.cert.der().clone(),
            key: pair.signing_key.serialize_der().into(),
        })
    }
    async fn connect(
        self,
        sender: bool,
        peer: CertificateDer<'static>,
        addr: SocketAddr,
        checked: bool,
    ) -> Result<(Endpoint, Connection)> {
        // Punch both NATs on the exact QUIC UDP socket before starting the handshake.
        let need_punch = !addr.ip().is_loopback();
        if need_punch {
            for _ in 0..4 {
                let _ = self.socket.send_to(b"PNCH", addr);
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            let mut drain = [0u8; 64];
            while self.socket.recv_from(&mut drain).is_ok() {}
        }
        let punch_stop = Arc::new(AtomicBool::new(false));
        let punch_task = if sender && need_punch {
            self.socket.try_clone().ok().map(|sock| {
                let stop = punch_stop.clone();
                tokio::spawn(async move {
                    while !stop.load(Ordering::Relaxed) {
                        let _ = sock.send_to(b"PNCH", addr);
                        tokio::time::sleep(Duration::from_millis(120)).await;
                    }
                })
            })
        } else {
            None
        };
        // Keep the portable ring backend explicit for this classical TLS 1.3 preview.
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let protocol = if checked { ALPN } else { b"portal-live/1" };
        let mut roots = rustls::RootCertStore::empty();
        roots.add(peer.clone())?;
        let mut transport = quinn::TransportConfig::default();
        transport
            .datagram_receive_buffer_size(Some(256 * 1024))
            .datagram_send_buffer_size(if checked { 32 * 1024 } else { 74 * 1024 })
            .keep_alive_interval(Some(Duration::from_secs(3)));
        let runtime = Arc::new(quinn::TokioRuntime);
        let (ep, conn) = if sender {
            let verifier = rustls::server::WebPkiClientVerifier::builder_with_provider(
                Arc::new(roots),
                provider.clone(),
            )
            .build()?;
            let mut tls = rustls::ServerConfig::builder_with_provider(provider)
                .with_protocol_versions(&[&rustls::version::TLS13])?
                .with_client_cert_verifier(verifier)
                .with_single_cert(vec![self.cert], self.key.into())?;
            tls.alpn_protocols = vec![protocol.to_vec()];
            let mut cfg =
                quinn::ServerConfig::with_crypto(Arc::new(QuicServerConfig::try_from(tls)?));
            cfg.transport_config(Arc::new(transport));
            let ep = Endpoint::new(Default::default(), Some(cfg), self.socket, runtime)?;
            let c = loop {
                let attempt = ep.accept().await.ok_or("endpoint closed")?;
                if let Ok(c) = attempt.await {
                    break c;
                }
            };
            (ep, c)
        } else {
            let mut tls = rustls::ClientConfig::builder_with_provider(provider)
                .with_protocol_versions(&[&rustls::version::TLS13])?
                .with_root_certificates(roots)
                .with_client_auth_cert(vec![self.cert], self.key.into())?;
            tls.alpn_protocols = vec![protocol.to_vec()];
            let mut cfg = quinn::ClientConfig::new(Arc::new(QuicClientConfig::try_from(tls)?));
            cfg.transport_config(Arc::new(transport));
            let ep = Endpoint::new(Default::default(), None, self.socket, runtime)?;
            let c = ep.connect_with(cfg, addr, NAME)?.await?;
            (ep, c)
        };
        punch_stop.store(true, Ordering::Relaxed);
        if let Some(t) = punch_task {
            t.abort();
        }
        let chain = conn
            .peer_identity()
            .ok_or("no peer")?
            .downcast::<Vec<CertificateDer>>()
            .map_err(|_| "peer identity")?;
        if chain.first() != Some(&peer) {
            return Err("unexpected peer certificate".into());
        }
        if conn.max_datagram_size().unwrap_or(0) < PAYLOAD + 13 {
            return Err("datagram budget".into());
        }
        Ok((ep, conn))
    }
}

fn valid(ts: &[u8]) -> bool {
    !ts.is_empty()
        && ts.len() <= PAYLOAD
        && ts.len().is_multiple_of(PACKET)
        && ts.chunks(PACKET).all(|p| p[0] == 0x47)
}

// Pipe reads on a dedicated thread. Flush whole TS packets immediately, even
// when a slow audio source cannot fill a full datagram.
fn ingest(mut input: impl Read, mut emit: impl FnMut(Vec<u8>) -> bool) -> io::Result<()> {
    let mut buf = [0u8; PAYLOAD];
    let mut pos = 0;
    loop {
        let n = input.read(&mut buf[pos..])?;
        if n == 0 {
            return if pos == 0 {
                Ok(())
            } else {
                Err(io::ErrorKind::UnexpectedEof.into())
            };
        }
        pos += n;
        let size = pos / PACKET * PACKET;
        if size > 0 {
            if !valid(&buf[..size]) {
                return Err(io::ErrorKind::InvalidData.into());
            }
            let mut data = vec![0; HEADER];
            data.extend_from_slice(&buf[..size]);
            if !emit(data) {
                return Ok(());
            }
            buf.copy_within(size..pos, 0);
            pos -= size;
        }
    }
}

async fn send(c: &Connection) -> Result<()> {
    let (mut tx, mut rx) = timeout(SETUP, c.accept_bi()).await??;
    let mut ready = [0u8];
    timeout(SETUP, rx.read_exact(&mut ready)).await??;
    if ready != [1] {
        return Err("bad start".into());
    }
    let (source, mut frames) = tokio::sync::mpsc::channel(16);
    std::thread::spawn(move || {
        let result = ingest(io::stdin().lock(), |v| source.blocking_send(Ok(v)).is_ok());
        if let Err(e) = result {
            let _ = source.blocking_send(Err(e));
        }
    });
    let mut fec = repair::Encoder::default();
    let mut seq = 0u64;
    let mut bytes = 0;
    loop {
        let frame = tokio::select! {
            v=frames.recv()=>v,
            _=c.closed()=>return Err("receiver disconnected".into())
        };
        let Some(data) = frame else { break };
        let mut data = data?;
        data[..HEADER].copy_from_slice(&seq.to_be_bytes());
        bytes += data.len() - HEADER;
        fec.add(&data[HEADER..]);
        c.send_datagram_wait(data.into()).await?;
        if seq % 8 == 7 {
            c.send_datagram_wait(fec.finish(seq).into()).await?;
        }
        seq += 1;
    }
    if seq == 0 {
        return Err("empty MPEG-TS input".into());
    }
    if !seq.is_multiple_of(8) {
        c.send_datagram_wait(fec.finish(seq - 1).into()).await?;
    }
    // FIN is reliable and can overtake media. Keep the connection open until
    // the receiver has drained its bounded reordering queue and replied.
    tx.write_all(&seq.to_be_bytes()).await?;
    tx.finish()?;
    let mut report = [0u8; 16];
    timeout(SETUP, rx.read_exact(&mut report)).await??;
    let received = u64::from_be_bytes(report[..8].try_into()?);
    let repaired = u64::from_be_bytes(report[8..].try_into()?);
    if received > seq || repaired > received {
        return Err("invalid acknowledgment".into());
    }
    eprintln!(
        "SENT bytes={bytes} datagrams={seq} received={received} rtt_us={} repaired={repaired}",
        c.rtt().as_micros()
    );
    Ok(())
}

#[derive(Default)]
struct Queue {
    next: u64,
    delivered: u64,
    repaired: u64,
    bytes: usize,
    pending: BTreeMap<u64, Vec<u8>>,
}
impl Queue {
    fn add(&mut self, data: &[u8]) -> Result<()> {
        if data.len() <= HEADER || !valid(&data[HEADER..]) {
            return Err("bad media packet".into());
        }
        let seq = u64::from_be_bytes(data[..HEADER].try_into()?);
        if seq == u64::MAX {
            return Err("sequence overflow".into());
        }
        if seq >= self.next {
            self.pending
                .entry(seq)
                .or_insert_with(|| data[HEADER..].to_vec());
        }
        Ok(())
    }
    fn drain(&mut self, out: &mut impl Write, skip: bool) -> Result<()> {
        while let Some((&first, _)) = self.pending.first_key_value() {
            if first != self.next && !skip && self.pending.len() < 128 {
                break;
            }
            let (_, data) = self.pending.pop_first().ok_or("queue")?;
            out.write_all(&data)?;
            out.flush()?;
            self.bytes += data.len();
            self.delivered += 1;
            self.next = first + 1;
        }
        Ok(())
    }
}
async fn receive(c: &Connection) -> Result<()> {
    let (mut tx, mut rx) = c.open_bi().await?;
    tx.write_all(&[1]).await?;
    let mut q = Queue::default();
    let mut fec = repair::Decoder::default();
    let mut out = io::stdout().lock();
    let mut end = None;
    let mut gap = None;
    let fin = async {
        let mut count = [0u8; 8];
        rx.read_exact(&mut count)
            .await
            .map(|_| u64::from_be_bytes(count))
    };
    tokio::pin!(fin);
    loop {
        let now = tokio::time::Instant::now();
        if let Some(n) = end {
            if q.next > n {
                return Err("inconsistent count".into());
            }
            if q.next == n {
                break;
            }
        }
        if !q.pending.is_empty() || end.is_some() {
            gap.get_or_insert(now + GAP);
        } else {
            gap = None;
        }
        tokio::select! {
            biased;
            _=sleep_until(gap.unwrap_or(now+SETUP)), if gap.is_some()=>{
                q.drain(&mut out,true)?;
                gap=None;
                if end.is_some(){break}
            }
            result=&mut fin, if end.is_none()=>{
                end=Some(result?);
                gap=Some(now+GAP);
            }
            data=c.read_datagram()=>{
                fec.accept(&data?,&mut q)?;
                q.drain(&mut out,false)?;
            }
        }
    }
    let total = end.ok_or("no end")?;
    if total == 0 || q.next > total || !q.pending.is_empty() {
        return Err("bad end".into());
    }
    out.flush()?;
    tx.write_all(&q.delivered.to_be_bytes()).await?;
    tx.write_all(&q.repaired.to_be_bytes()).await?;
    tx.finish()?;
    timeout(SETUP, tx.stopped()).await??;
    eprintln!(
        "RECEIVED bytes={} datagrams={} missing={} rtt_us={}",
        q.bytes,
        q.delivered,
        total - q.delivered,
        c.rtt().as_micros()
    );
    Ok(())
}

// Blood owns the opaque offer until either cancel or run consumes it.
/// # Safety
/// buf must hold cap writable bytes. meta must hold three writable u64 values.
#[no_mangle]
pub unsafe extern "C" fn peer_av_open(buf: *mut u8, cap: usize, meta: *mut u64) -> *mut Offer {
    let Ok(offer) = Offer::new() else {
        return std::ptr::null_mut();
    };
    let Ok(addr) = offer.socket.local_addr() else {
        return std::ptr::null_mut();
    };
    if offer.cert.len() > cap {
        return std::ptr::null_mut();
    }
    buf.copy_from_nonoverlapping(offer.cert.as_ptr(), offer.cert.len());
    meta.write(offer.cert.len() as u64);
    meta.add(1).write(addr.port() as u64);
    meta.add(2).write(offer.ext_port as u64);
    Box::into_raw(Box::new(offer))
}
/// # Safety
/// Consume one non-null, unused handle returned by peer_av_open.
#[no_mangle]
pub unsafe extern "C" fn peer_av_drop(ptr: *mut Offer) {
    drop(Box::from_raw(ptr))
}
/// # Safety
/// Consume a fresh non-null handle. cert must be readable for len bytes.
#[no_mangle]
pub unsafe extern "C" fn peer_av_run(
    ptr: *mut Offer,
    sender: i32,
    checked: i32,
    ip: u32,
    port: u16,
    cert: *const u8,
    len: usize,
) -> i32 {
    let offer = *Box::from_raw(ptr);
    let peer = CertificateDer::from(std::slice::from_raw_parts(cert, len).to_vec());
    let addr = SocketAddr::from((Ipv4Addr::from(ip), port));
    let Ok(rt) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return 1;
    };
    let result: Result<()> = rt.block_on(async move {
        let t = Instant::now();
        let (ep, c) =
            timeout(SETUP, offer.connect(sender != 0, peer, addr, checked != 0)).await??;
        eprintln!(
            "QUIC authenticated handshake_ms={} max_payload={PAYLOAD}",
            t.elapsed().as_millis()
        );
        if checked == 0 {
            if sender != 0 {
                latest::send(&c).await?
            } else {
                latest::receive(&c).await?
            }
        } else if sender != 0 {
            send(&c).await?
        } else {
            receive(&c).await?
        }
        c.close(0u32.into(), b"done");
        ep.wait_idle().await;
        Ok(())
    });
    match result {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("QUIC media error: {e}");
            2
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn packet(seq: u64) -> Vec<u8> {
        let mut v = seq.to_be_bytes().to_vec();
        let mut body = [0x47; PACKET];
        body[1] = seq as u8;
        v.extend_from_slice(&body);
        v
    }

    #[test]
    fn fragmented_pipe_reads_and_bad_input() {
        struct Short<'a>(&'a [u8]);
        impl Read for Short<'_> {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                self.0.read(&mut buf[..67])
            }
        }
        let mut input = Vec::new();
        for i in 0..14 {
            input.extend_from_slice(&packet(i)[HEADER..]);
        }
        let mut received = Vec::new();
        ingest(Short(&input), |data| {
            received.extend_from_slice(&data[HEADER..]);
            true
        })
        .unwrap();
        assert_eq!(input, received);
        assert!(ingest(&input[..input.len() - 1], |_| true).is_err());
        input[PACKET] = 0;
        assert!(ingest(input.as_slice(), |_| true).is_err());
    }

    #[test]
    fn reorder_deduplicate_and_skip_late_packets() {
        let mut q = Queue::default();
        let mut out = Vec::new();
        for seq in [1, 1, 0, 3] {
            q.add(&packet(seq)).unwrap();
            q.drain(&mut out, false).unwrap();
        }
        assert_eq!(q.delivered, 2);
        q.drain(&mut out, true).unwrap();
        q.add(&packet(2)).unwrap();
        q.drain(&mut out, false).unwrap();
        assert_eq!(q.next, 4);
        assert_eq!(
            out.chunks(PACKET).map(|p| p[1]).collect::<Vec<_>>(),
            [0, 1, 3]
        );
    }

    #[test]
    fn hostile_lengths_and_unbounded_gaps() {
        let mut q = Queue::default();
        for bytes in [
            vec![],
            vec![0; HEADER],
            packet(u64::MAX),
            vec![0x47; HEADER + PAYLOAD + PACKET],
        ] {
            assert!(q.add(&bytes).is_err())
        }
        for seq in 1..1000 {
            q.add(&packet(seq * 2)).unwrap();
            q.drain(&mut io::sink(), false).unwrap();
            assert!(q.pending.len() < 128);
        }
    }

    #[test]
    fn recover_each_single_loss_even_with_short_final_groups() {
        for n in 1..=8u64 {
            let mut encoder = repair::Encoder::default();
            let mut packets = Vec::new();
            let mut expected = Vec::new();
            for i in 0..n {
                let body = packet(i)[HEADER..].repeat(1 + (i as usize) % 6);
                encoder.add(&body);
                expected.extend_from_slice(&body);
                let mut v = i.to_be_bytes().to_vec();
                v.extend_from_slice(&body);
                packets.push(v);
            }
            let parity = encoder.finish(n - 1);
            for lost in 0..n {
                let mut decoder = repair::Decoder::default();
                let mut q = Queue::default();
                let mut output = Vec::new();
                decoder.accept(&parity, &mut q).unwrap();
                for i in (0..n).rev() {
                    if i != lost {
                        decoder.accept(&packets[i as usize], &mut q).unwrap();
                        q.drain(&mut output, false).unwrap();
                    }
                }
                q.drain(&mut output, false).unwrap();
                assert_eq!(output, expected);
                assert_eq!(q.repaired, 1);
            }
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn unrelated_server_certificate_is_rejected() {
        let server = Offer::new().unwrap();
        let client = Offer::new().unwrap();
        let other = Offer::new().unwrap();
        let addr = SocketAddr::from((
            Ipv4Addr::LOCALHOST,
            server.socket.local_addr().unwrap().port(),
        ));
        let client_cert = client.cert.clone();
        let running = tokio::spawn(server.connect(true, client_cert, addr, false));
        let failed = timeout(SETUP, client.connect(false, other.cert, addr, false))
            .await
            .unwrap();
        assert!(failed.is_err());
        running.abort();
    }
}
