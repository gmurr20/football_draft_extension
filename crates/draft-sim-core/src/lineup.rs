//! Exact generalized nested-flex weekly lineup solver, waiver floor, and coupled handcuffs (`Phase 1`).

use crate::types::NUM_POSITIONS;

/// Default fallback waiver streaming floors prior to self-calibration in Phase 1.
pub const DEFAULT_WAIVER_FLOOR: [f32; NUM_POSITIONS] = [15.0, 8.0, 8.5, 6.5, 7.2, 6.5];
