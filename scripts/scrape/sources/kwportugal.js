import { idFromUrl, normalizeListing } from "../lib/normalize.js";
import { createFetcher, sleepJittered } from "../lib/http.js";
import { cutAtLanguageSwitch } from "../lib/languageGuard.js";

const SOURCE_NAME = "KW Portugal";
const SOURCE_URL = "https://www.kwportugal.pt";
const GRAPHQL_URL = "https://api.web.soukwportugal.pt/graphql";
// Static key embedded in the site's Next.js bundle — not session-bound;
// confirmed reusable across requests without opening a browser (2026-12-07).
const GRAPHQL_TOKEN = "DBKX5qHvzBgBNpJa2BhV3c8kbngjGFJttslVEpc88gD7D6Th1vF1D9nf8hMWy1OzB";
const SITEMAP_INDEX_URL = "https://www.kwportugal.pt/sitemap-pt.xml";
const USER_AGENT =
  "PlotNexusBot/0.1 (+https://plotnexus.github.io; personal aggregator project; contact via github.com/PlotNexus)";

const PAGE_SIZE = 100;
const DELAY_BETWEEN_PAGES_MS = 2500;
const RETRY_BASE_DELAY_MS = 6000;
const MAX_RETRIES = 4;

// business_id values as returned by the GraphQL API
const BUSINESS_VENDA = 1;        // "For sale"
const BUSINESS_ARRENDAMENTO = 2; // "For rent"

// property_type.name values as returned by the API with Accept-Language: pt-PT
const RESIDENTIAL_TYPES_API = new Set(["Apartamento", "Moradia"]);

// Two logical "districts": one full paginated scan per business type.
// myShare(['venda', 'arrendamento']) with shardCount=4 assigns 'venda' to
// shard 0 and 'arrendamento' to shard 1; shards 2–3 skip KW entirely.
// A full scan of either type (~5 000–10 000 listings at PAGE_SIZE=100)
// finishes in under 10 minutes, well within each shard's time budget.
export const DISTRICTS_FULL = ["venda", "arrendamento"];

export const DETAIL_FETCH_DELAY_MS = DELAY_BETWEEN_PAGES_MS;

const fetchHtml = createFetcher({
  userAgent: USER_AGENT,
  retries: MAX_RETRIES,
  retryBaseDelayMs: RETRY_BASE_DELAY_MS,
});

async function graphqlQuery(query, variables = {}) {
  const text = await fetchHtml(GRAPHQL_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${GRAPHQL_TOKEN}`,
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = JSON.parse(text);
  if (json.errors) {
    throw new Error(`GraphQL: ${JSON.stringify(json.errors)}`);
  }
  return json.data;
}

function extractLocs(xml) {
  return Array.from(xml.matchAll(/<loc>([^<]+)<\/loc>/g), (m) => m[1]);
}

// URL format changed in Dec 2026: was ".../<idProperty>" (single segment),
// now ".../<idProperty>/<reference>" (e.g. /4/1196-5845). Using the sitemap
// avoids having to replicate the site's exact accent-stripping/slugification
// rules for the type/location path segments that precede those two segments.
async function listAllPropertyUrls() {
  const indexXml = await fetchHtml(SITEMAP_INDEX_URL);
  const subSitemaps = extractLocs(indexXml).filter((url) => url.includes("/imoveis/sitemap/"));

  const urlById = new Map();
  for (const sitemapUrl of subSitemaps) {
    const xml = await fetchHtml(sitemapUrl);
    for (const loc of extractLocs(xml)) {
      // The new two-segment tail is /<numericId>/<reference> where reference
      // may contain digits and dashes (e.g. "1196-5845" or "KWPT-039160").
      const match = /\/(\d+)\/[^/\s]+$/.exec(loc);
      if (match) urlById.set(Number(match[1]), loc);
    }
  }
  return urlById;
}

function stripHtml(html) {
  if (!html) return "";
  return String(html)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<\/li>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// KW's auto-generated listing footer — same string as before the API change.
function stripKnownBoilerplate(text) {
  return text.replace(/^[ \t]*your partner for life\.?[ \t]*\n?/gim, "");
}

const INLINE_DIVIDER = /[*\-_=~+#`…]{8,}/;
const LANGUAGE_LABEL =
  /\b(english|ingl[eê]s|espa[nñ]ol|espanhol|fran[cç]ais|franc[eê]s|deutsch|alem[aã]o|italiano)\s*:/i;

function truncateAtEarliestMarker(text) {
  const indices = [INLINE_DIVIDER, LANGUAGE_LABEL]
    .map((re) => re.exec(text)?.index)
    .filter((i) => i != null);
  return indices.length ? text.slice(0, Math.min(...indices)) : text;
}

function cleanDescription(raw) {
  if (!raw) return null;
  const stripped = stripKnownBoilerplate(truncateAtEarliestMarker(String(raw).trim()));
  return cutAtLanguageSwitch(stripped, { splitPattern: /\n/, joinSeparator: "\n" }) || null;
}

function locationLabel(p) {
  const parts = [p.parish?.name, p.municipality?.name, p.district?.name].filter(Boolean);
  return [...new Set(parts)].join(", ");
}

function buildTitle(p, location) {
  if (p.title && p.title.trim()) return p.title.trim();
  const rooms = p.number_of_rooms > 0 ? ` T${p.number_of_rooms}` : "";
  const isRent = p.property_business?.id === BUSINESS_ARRENDAMENTO;
  const verb = isRent ? "para arrendar" : "para venda";
  const typePt = p.property_type?.name === "Moradia" ? "Moradia" : "Apartamento";
  return `${typePt}${rooms} ${verb}${location ? ` em ${location}` : ""}`;
}

function sortedImages(images) {
  return (images || [])
    .slice()
    .sort((a, b) => (a.display_order ?? 0) - (b.display_order ?? 0))
    .map((img) => img.url)
    .filter(Boolean);
}

function toSummary(p, listingUrl) {
  if (!RESIDENTIAL_TYPES_API.has(p.property_type?.name)) return null;
  if (!listingUrl) return null;

  const isRent = p.property_business?.id === BUSINESS_ARRENDAMENTO;
  const location = locationLabel(p);
  // For rent listings: rent_price is consistently null in the API; price
  // holds the monthly value. For sale: price is the asking price.
  const price = isRent ? (p.rent_price || p.price) : p.price;

  return normalizeListing({
    id: idFromUrl(listingUrl, "kwportugal"),
    title: buildTitle(p, location),
    type: isRent ? "arrendamento" : "venda",
    price: price ?? null,
    location,
    bedrooms: p.number_of_rooms ?? null,
    bathrooms: p.number_of_bathrooms ?? null,
    area_m2: p.total_area || p.land_area || null,
    image: p.default_image_url || null,
    geo: null,
    sourceName: SOURCE_NAME,
    sourceUrl: SOURCE_URL,
    listingUrl,
  });
}

function toDetail(p) {
  const rawDesc = stripHtml(p.description);
  return {
    images: sortedImages(p.images),
    description: cleanDescription(rawDesc),
    features: {},
    area_util_m2: p.total_area || null,
    area_bruta_m2: p.total_area || null,
    ano_construcao: null,
    certificacao_energetica: p.energy_class_name || null,
    bathrooms: p.number_of_bathrooms ?? null,
    geo: null,
    published_at: p.created_at ? String(p.created_at).slice(0, 10) : null,
  };
}

const LISTING_QUERY = `
  query PropertiesPaginated($businessId: [Int]!, $limit: Int!, $cursor: String) {
    propertiesPaginated(business_id: $businessId, limit: $limit, cursor: $cursor) {
      data {
        id
        reference
        title
        price
        rent_price
        total_area
        land_area
        number_of_rooms
        number_of_bathrooms
        default_image_url
        property_business { id name }
        property_type { id name }
        district { name }
        municipality { name }
        parish { name }
      }
      next_cursor
    }
  }
`;

const DETAIL_QUERY = `
  query PropertyDetail($id: Int!) {
    property(id: $id) {
      id
      description
      total_area
      land_area
      number_of_rooms
      number_of_bathrooms
      energy_class_name
      created_at
      images { url display_order }
    }
  }
`;

function idFromListingUrl(listingUrl) {
  // Handle both old format ".../<id>" and new format ".../<id>/<reference>"
  const match = /\/(\d+)(?:\/[^/]+)?$/.exec(listingUrl);
  return match ? Number(match[1]) : null;
}

export async function fetchListingDetail(listingUrl) {
  const id = idFromListingUrl(listingUrl);
  if (id == null) throw new Error(`${listingUrl}: não foi possível extrair o id do url`);
  const data = await graphqlQuery(DETAIL_QUERY, { id });
  if (!data.property) throw new Error(`${listingUrl}: propriedade ${id} não encontrada na API GraphQL`);
  return toDetail(data.property);
}

async function scrapeBusinessType(businessId, urlById, maxListings) {
  const typeName = businessId === BUSINESS_ARRENDAMENTO ? "arrendamento" : "venda";
  const listings = [];
  let cursor = null;
  let pageNum = 0;

  while (listings.length < maxListings) {
    let pageData;
    try {
      const data = await graphqlQuery(LISTING_QUERY, {
        businessId: [businessId],
        limit: PAGE_SIZE,
        cursor,
      });
      pageData = data.propertiesPaginated;
    } catch (err) {
      console.error(`[kwportugal] falhou ${typeName} página ${pageNum}: ${err.message}`);
      break;
    }

    const items = pageData.data || [];
    for (const p of items) {
      if (listings.length >= maxListings) break;
      const listingUrl = urlById.get(p.id);
      const item = toSummary(p, listingUrl);
      if (item) listings.push(item);
    }

    pageNum++;
    const nextCursor = pageData.next_cursor;
    if (!nextCursor || items.length === 0) break;
    cursor = nextCursor;

    if (listings.length < maxListings) await sleepJittered(DELAY_BETWEEN_PAGES_MS);
  }

  console.log(`[kwportugal] ${typeName}: ${listings.length} anúncios (${pageNum} páginas)`);
  return listings;
}

export async function scrapeKWPortugal({ maxListingsPerQuery = 5000, districts } = {}) {
  const resolvedDistricts =
    districts ||
    (process.env.SCRAPE_DISTRICTS ? process.env.SCRAPE_DISTRICTS.split(",") : DISTRICTS_FULL);

  const urlById = await listAllPropertyUrls();
  console.log(`[kwportugal] sitemap: ${urlById.size} imóveis no total`);

  const all = [];
  for (const [i, district] of resolvedDistricts.entries()) {
    const businessId = district === "arrendamento" ? BUSINESS_ARRENDAMENTO : BUSINESS_VENDA;
    const items = await scrapeBusinessType(businessId, urlById, maxListingsPerQuery);
    all.push(...items);
    if (i < resolvedDistricts.length - 1) await sleepJittered(DELAY_BETWEEN_PAGES_MS);
  }

  const seen = new Set();
  const deduped = all.filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
  console.log(`[kwportugal] total: ${all.length} recolhidos, ${deduped.length} únicos`);
  return deduped;
}
