import { error, type RequestEvent } from "@sveltejs/kit";
import { commas, retryD1 } from "$lib/utils.ts";

let first = true;

const lastLocalBotRequest: {[key: string]: number} = {};

const bots = {
  "yandex.com/bots": "yandex",
  "claude": "claude",
  "Claude": "claude",
  "MJ12": "mj12",
  "SERanking": "SERanking",
  "DotBot": "DotBot",
  "Baiduspider": "Baiduspider",
  "applebot": "apple",
  "Applebot": "apple",
  "facebook": "facebook",
  "asn:132203,45090": "Tencent",
}

export async function limitBots(event: RequestEvent) {
  // check host header, because if its missing then its an internal request and should be allowed
  if(!event.request.headers.get("host")) return;

  const db = event.platform?.env?.DB.withSession();
  if(!db) return;
  if(first) {
    first = false;
    await db.prepare("create table if not exists bots (bot TEXT PRIMARY KEY, lastRequest INTEGER)")
      .run();
  }
  const ua = event.request.headers.get("user-agent");

  if(!ua) throw error(400, "User agent is required! If you are a bot, make sure to include either a link to contact info, or directly include contact info in the user-agent, so that I can contact you if your bot is misbehaving, instead of me just blocking you.");

  async function limit(bot: string) {
    if(lastLocalBotRequest[bot] === undefined) lastLocalBotRequest[bot] = 0;
    // check local before d1 to save d1 reads for when its being super spammy
    if(Date.now() - lastLocalBotRequest[bot] < 59e3) {
      throw error(429, "You are sending too many requests! Please respect the crawl-delay")
    }
    const db = event.platform?.env?.DB;
    const lastD1BotRequest = (db && await retryD1(() =>
      db.prepare("select lastRequest from bots where bot = ?")
        .bind(bot)
        .first<number>("lastRequest")
    )) ?? 0;
    const lastBotRequest = Math.max(lastLocalBotRequest[bot], lastD1BotRequest);
    if(Date.now() - lastBotRequest < 59e3) {
      if(lastBotRequest > lastLocalBotRequest[bot]) lastLocalBotRequest[bot] = lastBotRequest; // set local from d1
      console.debug(commas(Date.now() - lastBotRequest) + `ms since the last ${bot} request (from d1), blocking`)
      throw error(429, "You are sending too many requests! Please respect the crawl-delay")
    } else {
      lastLocalBotRequest[bot] = Date.now();
      console.debug(commas(Date.now() - lastBotRequest) + `ms since the last ${bot} request (from d1), allowing`)
      if(db) event.platform?.context?.waitUntil(retryD1(() =>
        db.prepare("insert into bots (bot, lastRequest) values (?, ?) " +
          "on conflict do " +
          "update set lastRequest = COALESCE(" +
          "MAX(excluded.lastRequest, bots.lastRequest), " +
          "excluded.lastRequest, " +
          "bots.lastRequest" +
          ")"
        )
          .bind(
            bot,
            lastLocalBotRequest[bot]
          )
          .run()
      ))
    }
  }
  const asn: number | undefined = event.platform?.cf?.asn;
  for (const [c, bot] of Object.entries(bots)) {
    if(c.startsWith("asn:")) {
      if(asn) {
        const list = c.substring("asn:".length)
          .split(",")
          .map(asn => Number(asn));

        if(list.includes(asn)) {
          await limit(bot);
          break;
        }
      }
    } else if(ua?.includes(c)) {
      await limit(bot);
      break;
    }
  }

}