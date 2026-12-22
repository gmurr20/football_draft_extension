//! Stack-allocated 512-bit drafted/available player mask (`[u64; 8]`).

pub const MAX_PLAYERS: usize = 512;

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
        self.0[player_id >> 6] |= 1u64 << (player_id & 63);
    }

    #[inline]
    pub fn remove(&mut self, player_id: usize) {
        debug_assert!(player_id < MAX_PLAYERS);
        self.0[player_id >> 6] &= !(1u64 << (player_id & 63));
    }

    #[inline]
    pub fn contains(&self, player_id: usize) -> bool {
        debug_assert!(player_id < MAX_PLAYERS);
        (self.0[player_id >> 6] & (1u64 << (player_id & 63))) != 0
    }
}
