// A parity datagram covers up to eight variable-size data datagrams.
// The high bit identifies parity. The remaining bits are the last sequence
// in the group. XOR the TS packet counts as well as the zero-padded payloads.
use super::{valid, Result, HEADER, PACKET, PAYLOAD};
use std::collections::BTreeMap;

const FLAG: u64 = 1 << 63;
#[derive(Default)]
struct Block {
    seen: u8,
    expected: u8,
    length: u8,
    body: Vec<u8>,
}
impl Block {
    fn mix(&mut self, n: u8, body: &[u8]) {
        self.length ^= n;
        if self.body.len() < body.len() {
            self.body.resize(body.len(), 0);
        }
        for (a, b) in self.body.iter_mut().zip(body) {
            *a ^= b;
        }
    }
}

#[derive(Default)]
pub(super) struct Encoder(Block);
impl Encoder {
    pub fn add(&mut self, data: &[u8]) {
        self.0.mix((data.len() / PACKET) as u8, data);
    }
    pub fn finish(&mut self, last: u64) -> Vec<u8> {
        let mut parity = Vec::with_capacity(HEADER + 1 + self.0.body.len());
        parity.extend_from_slice(&(last | FLAG).to_be_bytes());
        parity.push(self.0.length);
        parity.extend_from_slice(&self.0.body);
        self.0.length = 0;
        self.0.body.clear();
        parity
    }
}

#[derive(Default)]
pub(super) struct Decoder(BTreeMap<u64, Block>);
impl Decoder {
    pub fn accept(&mut self, data: &[u8], q: &mut super::Queue) -> Result<()> {
        if data.len() <= HEADER {
            return Err("short packet".into());
        }
        let tag = u64::from_be_bytes(data[..HEADER].try_into()?);
        let seq = tag & !FLAG;
        let base = seq & !7;
        if base + 8 <= q.next {
            return Ok(());
        }
        // Retain only a bounded window, even if packets have arbitrary IDs.
        while self.0.len() >= 32 && !self.0.contains_key(&base) {
            self.0.pop_first();
        }
        let b = self.0.entry(base).or_default();
        let bit = 1u8 << (seq - base);
        let payload = &data[HEADER..];
        if tag & FLAG != 0 {
            if b.expected != 0 {
                return Ok(());
            }
            if payload.len() <= 1
                || payload.len() > PAYLOAD + 1
                || !(payload.len() - 1).is_multiple_of(PACKET)
                || payload[0] > 7
            {
                return Err("bad parity".into());
            }
            b.expected = bit | (bit - 1);
            b.mix(payload[0], &payload[1..]);
        } else {
            if b.seen & bit != 0 {
                return Ok(());
            }
            q.add(data)?;
            b.seen |= bit;
            b.mix((payload.len() / PACKET) as u8, payload);
        }
        if b.expected == 0 {
            return Ok(());
        }
        if b.seen & !b.expected != 0 {
            return Err("invalid parity group".into());
        }
        let missing = b.expected & !b.seen;
        if missing.count_ones() == 1 {
            let index = base + u64::from(missing.trailing_zeros());
            let len = usize::from(b.length) * PACKET;
            if len > b.body.len() || !valid(&b.body[..len]) {
                return Err("invalid recovery".into());
            }
            if index >= q.next {
                q.pending.insert(index, b.body[..len].to_vec());
                q.repaired += 1;
            }
        }
        if missing.count_ones() <= 1 {
            self.0.remove(&base);
        }
        Ok(())
    }
}
