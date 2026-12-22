//! Stack-allocated 512-bit drafted/available player mask (`[u64; 8]`).

pub const MAX_PLAYERS: usize = 512;

/// Bitmask tracking drafted (set = `1`) vs. available (unset = `0`) players for `N <= 512`.
/// Occupies 64 bytes on the stack with zero heap allocations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct DraftMask(pub [u64; 8]);

impl DraftMask {
    #[inline]
    pub const fn new() -> Self {
        Self([0; 8])
    }

    #[inline]
    pub fn insert(&mut self, player_id: usize) {
        debug_assert!(player_id < MAX_PLAYERS);
        if player_id < MAX_PLAYERS {
            self.0[player_id >> 6] |= 1u64 << (player_id & 63);
        }
    }

    #[inline]
    pub fn remove(&mut self, player_id: usize) {
        debug_assert!(player_id < MAX_PLAYERS);
        if player_id < MAX_PLAYERS {
            self.0[player_id >> 6] &= !(1u64 << (player_id & 63));
        }
    }

    #[inline]
    pub fn contains(&self, player_id: usize) -> bool {
        debug_assert!(player_id < MAX_PLAYERS);
        if player_id < MAX_PLAYERS {
            (self.0[player_id >> 6] & (1u64 << (player_id & 63))) != 0
        } else {
            false
        }
    }

    /// Number of drafted (set) bits in this mask.
    #[inline]
    pub fn count_ones(&self) -> usize {
        self.0.iter().map(|w| w.count_ones() as usize).sum()
    }

    /// Returns `true` if no players are marked as drafted.
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.0 == [0; 8]
    }

    /// Zero-allocation iterator over all available (unset) player IDs in `0..num_players.min(MAX_PLAYERS)`.
    #[inline]
    pub fn iter_available(&self, num_players: usize) -> AvailableIter {
        let limit = num_players.min(MAX_PLAYERS);
        let mut words = [0u64; 8];
        let mut w = 0;
        while w < 8 {
            let word_start = w << 6;
            if word_start >= limit {
                break;
            }
            let remaining = limit - word_start;
            let mask = if remaining >= 64 {
                u64::MAX
            } else {
                (1u64 << remaining) - 1
            };
            words[w] = (!self.0[w]) & mask;
            w += 1;
        }
        let cur_word = words[0];
        AvailableIter {
            words,
            word_idx: 0,
            cur_word,
        }
    }
}

/// Stack-allocated iterator over available (unset) player IDs using `trailing_zeros`.
#[derive(Debug, Clone)]
pub struct AvailableIter {
    words: [u64; 8],
    word_idx: usize,
    cur_word: u64,
}

impl Iterator for AvailableIter {
    type Item = usize;

    #[inline]
    fn next(&mut self) -> Option<Self::Item> {
        while self.cur_word == 0 {
            self.word_idx += 1;
            if self.word_idx >= 8 {
                return None;
            }
            self.cur_word = self.words[self.word_idx];
        }
        let tz = self.cur_word.trailing_zeros() as usize;
        self.cur_word &= self.cur_word - 1;
        Some((self.word_idx << 6) + tz)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bitset_basic_insert_remove_contains_count() {
        let mut mask = DraftMask::new();
        assert!(mask.is_empty());
        assert_eq!(mask.count_ones(), 0);

        for id in [0, 1, 63, 64, 65, 127, 128, 255, 256, 510, 511] {
            assert!(!mask.contains(id));
            mask.insert(id);
            assert!(mask.contains(id));
        }
        assert!(!mask.is_empty());
        assert_eq!(mask.count_ones(), 11);

        // Idempotent insert
        mask.insert(511);
        assert_eq!(mask.count_ones(), 11);

        // Remove boundary bits
        mask.remove(0);
        mask.remove(64);
        mask.remove(511);
        assert!(!mask.contains(0));
        assert!(!mask.contains(64));
        assert!(!mask.contains(511));
        assert!(mask.contains(63));
        assert!(mask.contains(510));
        assert_eq!(mask.count_ones(), 8);
    }

    #[test]
    fn bitset_512_edge_cases_and_zero_alloc_iteration() {
        // Empty pool
        let mask = DraftMask::new();
        assert_eq!(mask.iter_available(0).count(), 0);

        // Full 512 players available
        let all_512: Vec<usize> = mask.iter_available(512).collect();
        assert_eq!(all_512.len(), 512);
        assert_eq!(all_512[0], 0);
        assert_eq!(all_512[511], 511);

        // Clamps above MAX_PLAYERS
        assert_eq!(mask.iter_available(1000).count(), 512);

        // Word-boundary sizes (63, 64, 65, 128, 511, 512)
        for n in [1, 63, 64, 65, 128, 255, 511, 512] {
            let mut m = DraftMask::new();
            m.insert(0);
            if n > 1 {
                m.insert(n - 1);
            }
            let avail: Vec<usize> = m.iter_available(n).collect();
            let expected_len = if n == 1 { 0 } else { n - 2 };
            assert_eq!(avail.len(), expected_len, "failed for n={n}");
            assert!(!avail.contains(&0));
            if n > 1 {
                assert!(!avail.contains(&(n - 1)));
                if n > 2 {
                    assert_eq!(avail[0], 1);
                    assert_eq!(*avail.last().unwrap(), n - 2);
                }
            }
        }

        // All 512 drafted => zero available
        let mut full = DraftMask::new();
        for id in 0..MAX_PLAYERS {
            full.insert(id);
        }
        assert_eq!(full.count_ones(), 512);
        assert_eq!(full.iter_available(512).next(), None);

        // Remove only the last bit (511) and middle bit (256)
        full.remove(256);
        full.remove(511);
        let remaining: Vec<usize> = full.iter_available(512).collect();
        assert_eq!(remaining, vec![256, 511]);
    }
}
