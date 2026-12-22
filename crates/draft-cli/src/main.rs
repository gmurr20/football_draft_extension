//! Native CLI sharing `draft-sim-core` (`parallel` feature) for format discovery,
//! `waiver_ppg` calibration, and CRN parity verification.

use std::fs;
use std::path::PathBuf;

use clap::{Parser, Subcommand};
use draft_sim_core::catalog::CompiledCatalog;
use draft_sim_core::types::{Catalog, LeagueFormat};

#[derive(Debug, Parser)]
#[command(name = "draft-cli", about = "Draft Copilot offline CLI")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Validate catalog and league fixture compilation.
    Validate {
        #[arg(long, default_value = "data/sample-catalog.json")]
        catalog: PathBuf,
        #[arg(long, default_value = "data/leagues/espn-12tm-ppr-1k.json")]
        league: PathBuf,
    },
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let cli = Cli::parse();
    match cli.command {
        Commands::Validate { catalog, league } => {
            let cat_raw = fs::read_to_string(&catalog)?;
            let lg_raw = fs::read_to_string(&league)?;
            let cat: Catalog = serde_json::from_str(&cat_raw)?;
            let lg: LeagueFormat = serde_json::from_str(&lg_raw)?;
            let compiled = CompiledCatalog::compile(&cat, &lg);
            println!(
                "Validated '{}' ({} players) against '{}' ({} teams, {} rounds).",
                cat.source,
                compiled.num_players,
                lg.name,
                lg.num_teams,
                lg.roster_slots.total_rounds()
            );
        }
    }
    Ok(())
}
