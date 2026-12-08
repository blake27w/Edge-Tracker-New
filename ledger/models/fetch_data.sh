#!/bin/bash
# Usage: bash fetch_data.sh <dir>   — downloads everything the prop models need into <dir>
set -e; D=${1:-./edge}; mkdir -p $D/dl/p $D/sched $D/pbp; cd $D
R=https://github.com/nflverse/nflverse-data/releases/download
curl -sfL -o pbp/pbp26new.csv.gz $R/pbp/play_by_play_2026.csv.gz
curl -sfL -o sched/games.csv https://raw.githubusercontent.com/nflverse/nfldata/master/data/games.csv
for f in stats_player/stats_player_week_2025.csv stats_player/stats_player_week_2026.csv snap_counts/snap_counts_2026.csv injuries/injuries_2026.csv; do curl -sfL -o dl/p/$(basename $f) $R/$f; done
S=https://github.com/sportsdataverse/sportsdataverse-data/releases/download
for f in espn_nba_player_boxscores/player_box_2026.parquet espn_nba_player_boxscores/player_box_2027.parquet; do curl -sfL -o dl/p/$(basename $f) $S/$f; done
pip install -q --break-system-packages pyarrow pandas numpy 2>/dev/null || true
echo "data ready in $D"
