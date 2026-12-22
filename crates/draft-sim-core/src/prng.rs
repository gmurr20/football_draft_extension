//! Seedable deterministic PRNG (`SplitMix64` + `Xoshiro256PlusPlus`) for CRN sub-streams.

use core::f32::consts::TAU;

/// Deterministic CRN sub-stream PRNG backed by `Xoshiro256PlusPlus`,
/// seeded via `SplitMix64` for independent sub-stream decorrelation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rng {
    state: [u64; 4],
}

#[inline]
fn splitmix64_next(state: &mut u64) -> u64 {
    *state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
    let mut z = *state;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

impl Rng {
    /// Construct a deterministic CRN sub-stream from `(seed, stream_a, stream_b)`.
    ///
    /// Mixing uses `SplitMix64` avalanche steps so nearby stream indices
    /// (e.g., `rollout_idx`, `stream_tag`, `pick_or_week`) produce uncorrelated states.
    pub fn from_seed_stream(seed: u64, stream_a: u64, stream_b: u64) -> Self {
        let mut sm = seed
            ^ stream_a.wrapping_mul(0x9E37_79B9_7F4A_7C15)
            ^ stream_b.wrapping_mul(0xBF58_476D_1CE4_E5B9);
        // Extra avalanche mix before expanding into Xoshiro256++ state.
        sm = splitmix64_next(&mut sm);
        let mut state = [
            splitmix64_next(&mut sm),
            splitmix64_next(&mut sm),
            splitmix64_next(&mut sm),
            splitmix64_next(&mut sm),
        ];
        if state == [0; 4] {
            state[0] = 0x9E37_79B9_7F4A_7C15;
        }
        Self { state }
    }

    /// Convenience constructor keyed by `(seed, rollout_idx, stream_tag, pick_or_week)`.
    #[inline]
    pub fn from_crn_key(seed: u64, rollout_idx: u64, stream_tag: u64, pick_or_week: u64) -> Self {
        let combined_a = rollout_idx ^ stream_tag.rotate_left(32);
        Self::from_seed_stream(seed, combined_a, pick_or_week)
    }

    /// Generate the next uniform `u64` via `Xoshiro256PlusPlus`.
    #[inline]
    pub fn next_u64(&mut self) -> u64 {
        let result = (self.state[0].wrapping_add(self.state[3]))
            .rotate_left(23)
            .wrapping_add(self.state[0]);
        let t = self.state[1] << 17;
        self.state[2] ^= self.state[0];
        self.state[3] ^= self.state[1];
        self.state[1] ^= self.state[2];
        self.state[0] ^= self.state[3];
        self.state[2] ^= t;
        self.state[3] = self.state[3].rotate_left(45);
        result
    }

    /// Generate a uniform `f32` strictly in `[0.0, 1.0)`.
    #[inline]
    pub fn next_f32(&mut self) -> f32 {
        ((self.next_u64() >> 40) as f32) * (1.0 / ((1u32 << 24) as f32))
    }

    /// Generate a standard normal `N(0, 1)` variate via Box-Muller transform.
    /// Guaranteed finite.
    #[inline]
    pub fn next_standard_normal(&mut self) -> f32 {
        let u1 = (1.0 - self.next_f32()).max(1e-7);
        let u2 = self.next_f32();
        (-2.0 * u1.ln()).sqrt() * (TAU * u2).cos()
    }

    /// Generate a fast symmetric zero-mean unit-variance bell-curve variate
    /// (Irwin-Hall order 4) using a single `next_u64()` call with zero transcendentals.
    #[inline]
    pub fn next_fast_normal(&mut self) -> f32 {
        const INV_65536: f32 = 1.0 / 65536.0;
        const SQRT_3: f32 = 1.732_050_8;
        let x = self.next_u64();
        let sum = ((x & 0xFFFF) as f32
            + ((x >> 16) & 0xFFFF) as f32
            + ((x >> 32) & 0xFFFF) as f32
            + ((x >> 48) & 0xFFFF) as f32)
            * INV_65536;
        (sum - 2.0) * SQRT_3
    }

    /// Generate a standard Gumbel(0, 1) variate `-ln(-ln(U))`.
    /// Guaranteed finite.
    #[inline]
    pub fn next_gumbel(&mut self) -> f32 {
        let u = self.next_f32().clamp(1e-7, 1.0 - 1e-7);
        -(-(u.ln())).ln()
    }

    /// Draw a Bernoulli(`p`) trial. Always consumes 1 uniform draw for CRN stream alignment.
    #[inline]
    pub fn bernoulli(&mut self, p: f32) -> bool {
        let u = self.next_f32();
        if p <= 0.0 {
            false
        } else if p >= 1.0 {
            true
        } else {
            u < p
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prng_cross_stream_determinism_and_independence() {
        let mut a1 = Rng::from_seed_stream(42, 7, 13);
        let mut a2 = Rng::from_seed_stream(42, 7, 13);
        let mut b = Rng::from_seed_stream(42, 7, 14);
        let mut c = Rng::from_seed_stream(42, 8, 13);

        for _ in 0..64 {
            assert_eq!(a1.next_u64(), a2.next_u64());
        }

        // Different stream keys must diverge immediately
        let seq_a: Vec<u64> = (0..8)
            .map(|_| Rng::from_seed_stream(42, 7, 13).next_u64())
            .collect();
        let mut b_seq = Vec::new();
        let mut c_seq = Vec::new();
        for _ in 0..8 {
            b_seq.push(b.next_u64());
            c_seq.push(c.next_u64());
        }
        assert_ne!(seq_a[0], b_seq[0]);
        assert_ne!(seq_a[0], c_seq[0]);
        assert_ne!(b_seq[0], c_seq[0]);

        // CRN key helper determinism
        let mut k1 = Rng::from_crn_key(999, 5, 1, 12);
        let mut k2 = Rng::from_crn_key(999, 5, 1, 12);
        let mut k3 = Rng::from_crn_key(999, 5, 2, 12);
        assert_eq!(k1.next_u64(), k2.next_u64());
        assert_ne!(k1.next_u64(), k3.next_u64());
    }

    #[test]
    fn prng_distributions_bounds_and_moments() {
        let mut rng = Rng::from_seed_stream(12345, 0, 0);
        let n = 10_000;
        let mut sum_u = 0.0f64;
        let mut sum_norm = 0.0f64;
        let mut sum_norm_sq = 0.0f64;
        let mut sum_fast = 0.0f64;
        let mut sum_fast_sq = 0.0f64;
        let mut sum_gumbel = 0.0f64;

        for _ in 0..n {
            let u = rng.next_f32();
            assert!((0.0..1.0).contains(&u), "u out of [0, 1): {u}");
            sum_u += u as f64;

            let z = rng.next_standard_normal();
            assert!(z.is_finite());
            sum_norm += z as f64;
            sum_norm_sq += (z as f64) * (z as f64);

            let fz = rng.next_fast_normal();
            assert!(fz.is_finite());
            sum_fast += fz as f64;
            sum_fast_sq += (fz as f64) * (fz as f64);

            let g = rng.next_gumbel();
            assert!(g.is_finite());
            sum_gumbel += g as f64;
        }

        let mean_u = sum_u / n as f64;
        assert!((mean_u - 0.5).abs() < 0.02, "mean_u={mean_u}");

        let mean_norm = sum_norm / n as f64;
        let var_norm = sum_norm_sq / n as f64 - mean_norm * mean_norm;
        assert!(mean_norm.abs() < 0.05, "mean_norm={mean_norm}");
        assert!((var_norm - 1.0).abs() < 0.08, "var_norm={var_norm}");

        let mean_fast = sum_fast / n as f64;
        let var_fast = sum_fast_sq / n as f64 - mean_fast * mean_fast;
        assert!(mean_fast.abs() < 0.05, "mean_fast={mean_fast}");
        assert!((var_fast - 1.0).abs() < 0.08, "var_fast={var_fast}");

        // Euler-Mascheroni constant ~ 0.5772
        let mean_gumbel = sum_gumbel / n as f64;
        assert!((mean_gumbel - 0.5772).abs() < 0.06, "mean_gumbel={mean_gumbel}");
    }

    #[test]
    fn prng_bernoulli_edge_cases() {
        let mut rng = Rng::from_seed_stream(77, 1, 2);
        let mut hits_30 = 0usize;
        for _ in 0..2000 {
            assert!(!rng.bernoulli(0.0));
            assert!(!rng.bernoulli(-0.5));
            assert!(rng.bernoulli(1.0));
            assert!(rng.bernoulli(1.5));
            if rng.bernoulli(0.3) {
                hits_30 += 1;
            }
        }
        let freq = hits_30 as f32 / 2000.0;
        assert!((freq - 0.3).abs() < 0.04, "freq={freq}");
    }
}
