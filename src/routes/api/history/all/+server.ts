import type { RequestHandler } from "@sveltejs/kit";
import { json } from "@sveltejs/kit";
import { isLargeNearWan, isNearWan } from "$lib/timeUtils.ts";

export const GET = (async ({platform, params, locals, fetch}) => {
  const kvShows = fetch("/api/history/year/all").then(r => r.json());
  const oldShows = import("$lib/history/oldHistory.ts");

  return json([
    ...(await kvShows),
    ...((await oldShows).history)
  ], {
    headers: {
      "Cache-Control": `public, max-age=${isLargeNearWan() ? (isNearWan() ? 60 : 30 * 60) : 12 * 60 * 60}`
    }
  })
}) satisfies RequestHandler;