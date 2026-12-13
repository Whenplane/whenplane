import { error, type RequestEvent } from "@sveltejs/kit";
import { commas, retryD1 } from "$lib/utils.ts";

let first = true;

const lastLocalBotRequest: {[key: string]: {lastRequest: number, lastUrl?: string | null}} = {};

const bots = {
  "facebook": "facebook",
  "meta-webindexer": "facebook",
  "yandex.com/bots": "yandex",
  "ClaudeBot": "claude",
  "MJ12": "mj12",
  "SERanking": "SERanking",
  "DotBot": "DotBot",
  "Baiduspider": "Baiduspider",
  "applebot": "apple",
  "Applebot": "apple",
  "amazon": "amazon",
  "Amzn-SearchBot": "amazon",
  "asn:132203,45090": "Tencent",
  "WP-Safe-Scanner": "WP-Safe-Scanner",
  "sogou": "sogou",
  "Semrush": "Semrush",
  "Barkrowler": "Barkrowler",
  "bing": "bing",
  "dataforseo": "dataforseo",
  "exa": "exa",
  "perplexity": "perplexity",
  "keenable": "keenable",
  "internet-measurement": "internet-measurement",
  "Ecommerce research feasibility": "Ecommerce research feasibility",
  "WordPress.com": "wordpress",
  "Palo Alto Networks": "PaloAlto",
  "TrustedByPeople": "TrustedByPeople",
  "techleads": "techleads",
  "veskon": "veskon",
  "webatla": "webatla",
  "Thinkers/": "Thinkers",
  "webtuner": "webtuner",
  "bytedance": "bytedance",
  "wpbot": "wpbot",
  "url-classification.io": "url-classification.io",
  "Dataprovider.com": "Dataprovider.com",
  "halomelette": "halomelette",
  "WordPress/": "WordPress",
  "ShapBot/": "ShapBot",
  "scrapy": "scrapy",
  "epochal": "epochal",
  "example.com": "example.com",
  "Go-http": "Go-http",
  "node": "node",
  "Bun/": "bun",
  "python-": "python",
}

const CRAWL_DELAY = 60e3;
const SAME_URL_CRAWL_DELAY = 30 * 60e3;

// Hoisted so we don't re-parse/rebuild these on every request.
type ParsedBotEntry =
  | { type: "ua", match: string, bot: string }
  | { type: "asn", asns: Set<number>, bot: string };

const botEntries: ParsedBotEntry[] = Object.entries(bots).map(([key, bot]) => {
  if(key.startsWith("asn:")) {
    return {
      type: "asn",
      asns: new Set(key.substring("asn:".length).split(",").map(Number)),
      bot
    };
  }
  return { type: "ua", match: key, bot };
});

export async function limitBots(event: RequestEvent) {
  // check host header, because if its missing then its an internal request and should be allowed
  if(!event.request.headers.get("host")) return;
  const isAPI = event.url.pathname.startsWith("/api");

  const db = event.platform?.env?.DB.withSession();
  if(!db) return;
  // if(first) {
  //   first = false;
  //   await db.prepare("create table if not exists bots (bot TEXT PRIMARY KEY, lastRequest INTEGER, lastUrl TEXT)")
  //     .run();
  // }
  const ua = event.request.headers.get("user-agent");

  if(!ua || ua === "Foot")
    throw error(400, "A valid User-Agent header is required! If you are a bot, please identify yourself and make sure to include either a link to contact info, or directly include contact info in the user-agent, so that I can contact you if your bot is misbehaving, instead of me just blocking you.");

  async function limit(bot: string) {
    const urlStr = (() => {
      const parts = event.url.toString().split(event.url.host);
      parts.shift();
      return parts.join(event.url.host);
    })();
    if(lastLocalBotRequest[bot] === undefined) {
      lastLocalBotRequest[bot] = { lastRequest: 0 };
    } else {
      // check local before d1 to save d1 reads for when its being super spammy
      if(Date.now() - lastLocalBotRequest[bot].lastRequest < CRAWL_DELAY) {
        throw error(429, "You are sending too many requests! Please respect the crawl-delay. If you are not a bot, contact support@whenplane.com");
      }
      if(!isAPI && urlStr === lastLocalBotRequest[bot].lastUrl && Date.now() - lastLocalBotRequest[bot].lastRequest < SAME_URL_CRAWL_DELAY) {
        throw error(429, "You already crawled this url recently! If you are not a bot, contact support@whenplane.com");
      }
    }
    const lastD1BotRequestRow = (db && await retryD1(() =>
      db.prepare("select lastRequest, lastUrl from bots where bot = ?")
        .bind(bot)
        .first<{lastRequest: number, lastUrl: string | null}>()
    )) ?? {lastRequest: 0, lastUrl: null};
    const lastBotRequest = Math.max(lastLocalBotRequest[bot].lastRequest, lastD1BotRequestRow.lastRequest);
    if(lastBotRequest > lastLocalBotRequest[bot].lastRequest) {
      lastLocalBotRequest[bot].lastRequest = lastBotRequest; // set local from d1
      lastLocalBotRequest[bot].lastUrl = lastD1BotRequestRow.lastUrl;
    }
    const distance = Date.now() - lastBotRequest;
    if(distance < CRAWL_DELAY) {
      console.debug(commas(distance) + `ms since the last ${bot} request (from d1), blocking`)
      throw error(429, "You are sending too many requests! Please respect the crawl-delay. If you are not a bot, contact support@whenplane.com")
    } else if(!isAPI && urlStr === lastD1BotRequestRow.lastUrl && distance < SAME_URL_CRAWL_DELAY) {
      console.debug(commas(distance) + `ms since the last ${bot} ${urlStr} request (from d1), blocking`)
      throw error(429, "You already crawled this url recently! If you are not a bot, contact support@whenplane.com")
    } else {
      lastLocalBotRequest[bot].lastRequest = Date.now();
      lastLocalBotRequest[bot].lastUrl = urlStr;
      console.debug(commas(distance) + `ms since the last ${bot} request (from d1), allowing`)
      if(db) event.platform?.context?.waitUntil(retryD1(() =>
        db.prepare("insert into bots (bot, lastRequest, lastUrl) values (?, ?, ?) " +
          "on conflict do " +
          "update set lastRequest = COALESCE(" +
          "MAX(excluded.lastRequest, bots.lastRequest), " +
          "excluded.lastRequest, " +
          "bots.lastRequest" +
          "), " +
          "lastUrl = CASE WHEN COALESCE(bots.lastRequest, 0) <= excluded.lastRequest " +
          "THEN excluded.lastUrl ELSE bots.lastUrl END"
        )
          .bind(
            bot,
            lastLocalBotRequest[bot].lastRequest,
            lastLocalBotRequest[bot].lastUrl ?? null
          )
          .run()
      ))
    }
  }
  const asn: number | undefined = event.platform?.cf?.asn;
  for (const entry of botEntries) {
    if(entry.type === "ua") {
      if(ua.includes(entry.match)) {
        await limit(entry.bot);
        return;
      }
    } else if(asn !== undefined && entry.asns.has(asn)) {
      await limit(entry.bot);
      return;
    }
  }

}