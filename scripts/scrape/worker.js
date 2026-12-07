import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  scrapeImovirtual,
  fetchListingDetail as fetchImovirtualDetail,
  DISTRICTS_FULL as IMOVIRTUAL_DISTRICTS,
  DETAIL_FETCH_DELAY_MS as IMOVIRTUAL_DETAIL_DELAY_MS,
} from "./sources/imovirtual.js";
import {
  scrapeCentury21,
  fetchListingDetail as fetchCentury21Detail,
  DISTRICTS_FULL as CENTURY21_DISTRICTS,
  DETAIL_FETCH_DELAY_MS as CENTURY21_DETAIL_DELAY_MS,
} from "./sources/century21.js";
import {
  scrapeKWPortugal,
  fetchListingDetail as fetchKWPortugalDetail,
  DISTRICTS_FULL as KWPORTUGAL_DISTRICTS,
  DETAIL_FETCH_DELAY_MS as KWPORTUGAL_DETAIL_DELAY_MS,
} from "./sources/kwportugal.js";
import {
  scrapeEra,
  fetchListingDetail as fetchEraDetail,
  DISTRICTS_FULL as ERA_DISTRICTS,
  DETAIL_FETCH_DELAY_MS as ERA_DETAIL_DELAY_MS,
} from "./sources/era.js";
import {
  scrapeIdealista,
  fetchListingDetail as fetchIdealistaDetail,
  DISTRICTS_FULL as IDEALISTA_DISTRICTS,
  DETAIL_FETCH_DELAY_MS as IDEALISTA_DETAIL_DELAY_MS,
} from "./sources/idealista.js";
import {
  scrapeComprarCasa,
  fetchListingDetail as fetchComprarCasaDetail,
  DISTRICTS_FULL as COMPRARCASA_DISTRICTS,
  DETAIL_FETCH_DELAY_MS as COMPRARCASA_DETAIL_DELAY_MS,
} from "./sources/comprarCasa.js";
import {
  scrapeSothebys,
  fetchListingDetail as fetchSothebysDetail,
  DISTRICTS_FULL as SOTHEBYS_DISTRICTS,
  DETAIL_FETCH_DELAY_MS as SOTHEBYS_DETAIL_DELAY_MS,
} from "./sources/sothebys.js";
import {
  scrapeZome,
  fetchListingDetail as fetchZomeDetail,
  DISTRICTS_FULL as ZOME_DISTRICTS,
  DETAIL_FETCH_DELAY_MS as ZOME_DETAIL_DELAY_MS,
} from "./sources/zome.js";
import { sleepJittered } from "./lib/http.js";
import { loadPreviousListings, pickEnrichmentCandidates, alreadyEnrichedIds, capImages } from "./lib/merge.js";

// One shard of the national sweep, across every registered source: each
// source's own district/location list is split independently across the
// shard count, so no single job (and likely no single runner IP) ever
// makes a source's full national sweep by itself. Running N of these as
// parallel GitHub Actions matrix jobs writes one JSON file per shard for
// finalize.js to combine.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUTPUT_DIR = path.join(__dirname, "shard-output");
const LISTINGS_DIR = path.join(__dirname, "..", "..", "data", "listings");

const shardIndex = Number(process.env.SHARD_INDEX ?? 0);
const shardCount = Number(process.env.SHARD_COUNT ?? 1);
const maxDetailPerShardSource = Number(process.env.MAX_DETAIL_PER_SHARD_SOURCE ?? 20);

// A GitHub Actions job hit by its `timeout-minutes` is killed outright —
// every remaining step, including uploading the shard's own output as an
// artifact, is skipped, not just the current one. That silently discarded
// an entire shard's progress on a large catch-up burst even though the
// script itself was saving incrementally to local disk the whole time.
// So the script polices its own budget and stops itself well short of
// the job-level timeout, exiting normally so the upload step still runs.
const START_TIME = Date.now();
const maxRuntimeMs = Number(process.env.MAX_RUNTIME_MINUTES ?? 165) * 60 * 1000;
function timeBudgetExceeded() {
  return Date.now() - START_TIME > maxRuntimeMs;
}

// RE/MAX isn't registered here (or in index.js) anymore — see index.js's
// matching comment for why (datacenter IPs now get a Cloudflare-level 405
// from its search API; confirmed the identical request works fine from a
// residential connection). Moved to run-remax-manual.js, folded into
// run-full-scrape.bat.
//
// CASA SAPO isn't registered here either anymore, same reasoning as
// RE/MAX above — confirmed via a real run's logs (2026-11-03) that it
// 429s on every single request from GitHub Actions' IPs, exhausting all
// retries, while the exact same scraper works fine from the Pi's
// residential connection (see run-dietpi-scrape.sh, which still covers
// this source nightly via index.js). A monthly GH-Actions-only backup
// run was tried (run-casasapo-backup.js + casasapo-backup.yml) on the
// idea that it was just rate-limiting rather than an outright block, but
// both real runs (2026-11-15, 2026-12-01) hit the same 429 on literally
// every single query and collected 0 listings before timing out - a
// hard block, not a backup worth keeping. Removed.
const SOURCES = [
  {
    name: "imovirtual",
    districts: IMOVIRTUAL_DISTRICTS,
    scrape: scrapeImovirtual,
    fetchDetail: fetchImovirtualDetail,
    detailDelayMs: IMOVIRTUAL_DETAIL_DELAY_MS,
  },
  {
    name: "century21",
    districts: CENTURY21_DISTRICTS,
    scrape: scrapeCentury21,
    fetchDetail: fetchCentury21Detail,
    detailDelayMs: CENTURY21_DETAIL_DELAY_MS,
  },
  {
    name: "kwportugal",
    districts: KWPORTUGAL_DISTRICTS,
    scrape: scrapeKWPortugal,
    fetchDetail: fetchKWPortugalDetail,
    detailDelayMs: KWPORTUGAL_DETAIL_DELAY_MS,
  },
  {
    name: "era",
    districts: ERA_DISTRICTS,
    scrape: scrapeEra,
    fetchDetail: fetchEraDetail,
    detailDelayMs: ERA_DETAIL_DELAY_MS,
    // By far the biggest backlog (13k+ listings, lowest enrichment % of
    // any source) — double the default budget. A public-API source would
    // get this raised further without a second thought, but ERA's
    // endpoint is undocumented (reverse-engineered DNN Services Framework
    // call), so this is a deliberately modest first step rather than a
    // jump straight to something large; worth validating on a real run
    // before raising it again.
    maxDetail: 40,
  },
  {
    name: "idealista",
    districts: IDEALISTA_DISTRICTS,
    scrape: scrapeIdealista,
    fetchDetail: fetchIdealistaDetail,
    detailDelayMs: IDEALISTA_DETAIL_DELAY_MS,
    // Metered at 750 requests/month on the free RapidAPI tier — a tiny
    // fraction of the other sources' default budget would burn through a
    // month's quota in days.
    maxDetail: 5,
  },
  {
    name: "comprarcasa",
    districts: COMPRARCASA_DISTRICTS,
    scrape: scrapeComprarCasa,
    fetchDetail: fetchComprarCasaDetail,
    detailDelayMs: COMPRARCASA_DETAIL_DELAY_MS,
  },
  {
    name: "sothebys",
    districts: SOTHEBYS_DISTRICTS,
    scrape: scrapeSothebys,
    fetchDetail: fetchSothebysDetail,
    detailDelayMs: SOTHEBYS_DETAIL_DELAY_MS,
  },
  {
    name: "zome",
    districts: ZOME_DISTRICTS,
    scrape: scrapeZome,
    fetchDetail: fetchZomeDetail,
    detailDelayMs: ZOME_DETAIL_DELAY_MS,
  },
];

function myShare(list) {
  return list.filter((_, i) => i % shardCount === shardIndex);
}

async function main() {
  const { listings: previousListings } = await loadPreviousListings(LISTINGS_DIR);
  const enrichedIds = alreadyEnrichedIds(previousListings);

  const allListings = [];
  const detail = {};

  await fs.mkdir(OUTPUT_DIR, { recursive: true });
  const outputPath = path.join(OUTPUT_DIR, `shard-${shardIndex}.json`);

  // Written after every fetch (not just once at the end) so a run that
  // gets killed by the job timeout mid-burst still leaves finalize.js a
  // usable partial result instead of losing the whole shard's work.
  async function saveProgress() {
    await fs.writeFile(outputPath, JSON.stringify({ listings: allListings, detail }, null, 2) + "\n");
  }

  for (const source of SOURCES) {
    if (timeBudgetExceeded()) {
      console.log(`[shard ${shardIndex}] orçamento de tempo esgotado, a saltar ${source.name}`);
      continue;
    }

    const districts = myShare(source.districts);
    console.log(`[shard ${shardIndex}/${shardCount}] ${source.name}: ${districts.join(", ") || "(nenhum)"}`);

    const listings = districts.length ? await source.scrape({ districts }) : [];
    console.log(`[shard ${shardIndex}] ${source.name} OK — ${listings.length} anúncios`);
    allListings.push(...listings);
    await saveProgress();

    // A source with no fetchDetail has nothing to enrich here — every
    // source registered today defines one, but this guard lets a future
    // source opt out safely instead of crashing on a missing function.
    if (!source.fetchDetail) continue;

    // Read-only snapshot of data/listings/ as checked out at the start of
    // the run — good enough since each shard only ever touches listings
    // from its own districts, so shards can't collide on ids.
    const candidates = pickEnrichmentCandidates(listings, enrichedIds, source.maxDetail ?? maxDetailPerShardSource);
    console.log(`[shard ${shardIndex}] ${source.name}: ${candidates.length} anúncios a enriquecer`);

    for (const [i, item] of candidates.entries()) {
      if (timeBudgetExceeded()) {
        console.log(
          `[shard ${shardIndex}] orçamento de tempo esgotado a meio de ${source.name} (${i}/${candidates.length} feitos) — a terminar de forma limpa`
        );
        break;
      }
      try {
        const detailData = await source.fetchDetail(item.listing_url);
        detail[item.id] = {
          ...detailData,
          images: capImages(detailData.images),
          detail_fetched_at: new Date().toISOString().slice(0, 10),
        };
        console.log(`[shard ${shardIndex}] ${source.name} OK — ${item.id} (${detailData.images.length} fotos)`);
      } catch (err) {
        console.error(`[shard ${shardIndex}] ${source.name} falhou em ${item.listing_url}: ${err.message}`);
      }
      await saveProgress();
      if (i < candidates.length - 1) await sleepJittered(source.detailDelayMs);
    }
  }

  console.log(`[shard ${shardIndex}] escrito ${outputPath}`);
}

main().catch((err) => {
  console.error(`[shard ${shardIndex}] erro fatal:`, err);
  process.exit(1);
});
