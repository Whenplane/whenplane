import { error } from "@sveltejs/kit";
import { type HistoricalEntry, retryD1, type YoutubeThumbnail, type YoutubeThumbnails } from "$lib/utils.ts";
import type { MMShow } from "$lib/merch-messages/mm-types.ts";
import type { PageServerLoad } from "./$types";
import type { AlternateTimeRow } from "../../api/alternateStartTimes/+server.ts";
import { version } from "$app/environment";

export const load = (async ({platform, fetch}) => {

  const db = platform?.env?.MERCHMESSAGES_DB.withSession();
  if(!db) throw error(503, "DB unavailable!");

  const alternateStartTimesP = fetch("/api/alternateStartTimes?v="+version)
    .then(r => r.json() as Promise<AlternateTimeRow[]>)

  const shows = await retryD1(() =>
    db.prepare("select * from shows order by releaseDate DESC")
      .bind()
      .all<MMShow>()
      .then(r => r.results)
  );

  const years: {[year: string]: Promise<HistoricalEntry[]>} = {};

  const thumbnailPromises: [string, Promise<YoutubeThumbnails>][] = [];
  const countingPromises: Promise<[string, number, number]>[] = [];
  for (const show of shows) {
    const year = show.showId.split("/")[0];
    thumbnailPromises.push([show.showId, (async () => {
      if(typeof years[year] === "undefined") {
        years[year] = fetch("/api/history/year/" + year)
          .then(r => r.json())
      }
      const yearList = await years[year];

      let thumbnails = yearList
        .find((r) => r.name === show.showId)
        ?.metadata?.thumbnails;

      if(!thumbnails) {
        thumbnails = await fetch("/api/history/show/" + show.showId)
          .then(r => r.json())
          .then(showMeta => showMeta?.value?.thumbnails ?? showMeta?.value?.snippet?.thumbnails)
      }

      return thumbnails!;
    })()])
    if(show.messageCount !== null && show.replyCount !== null) continue;
    if(show.status !== "complete") continue;
    countingPromises.push((async () => {

      const counts = await retryD1(() =>
        db.prepare("select type, count(*) as count from merch_messages_v2 where show=? group by type")
          .bind(show.showId)
          .all<{type: "message" | "reply", count: number}>()
          .then(r => r.results)
      );

      const messageCount = counts.find(c => c.type === "message")?.count ?? 0;
      const replyCount = counts.find(c => c.type === "reply")?.count ?? 0;

      platform?.context?.waitUntil(
        retryD1(() =>
          db.prepare("update shows set messageCount=?, replyCount=? where showId=?")
            .bind(messageCount, replyCount, show.showId)
            .run()
        )
      )

      return [show.showId, messageCount, replyCount] as [string, number, number];

    })());
  }
  const showById = new Map(shows.map(show => [show.showId, show]));
  await Promise.all(countingPromises).then(entries => {
    for(const [showId, messageCount, replyCount] of entries) {
      const show = showById.get(showId);
      if(!show) continue;
      show.messageCount = messageCount;
      show.replyCount = replyCount;
    }
  });

  // wait for the first 10 shows to finish fetching its thumbnail before we send the response
  const first10thumbs: {[show: string]: YoutubeThumbnails} = Object.fromEntries(
    await Promise.all(
      thumbnailPromises.splice(0, 10)
        .map(async ([k, v]) => [k, await v])
    )
  );



  return {
    shows,
    first10thumbs,
    showThumbnails: Object.fromEntries(thumbnailPromises),
    alternateStartTimes: await alternateStartTimesP
  };

}) satisfies PageServerLoad;