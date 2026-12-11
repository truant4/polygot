/**
 * POST /api/convert   { source, from, to }  →  { code, diagnostics }
 *
 * The same `getConverter` the browser uses, exposed server-side so non-browser
 * clients (curl, CI, other apps) can convert code too. No new logic lives here.
 */
import { getConverter } from "@/lib/core/registry";

export async function POST(request: Request) {
  let body: { source?: unknown; from?: unknown; to?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const { source, from, to } = body;
  if (typeof source !== "string" || typeof from !== "string" || typeof to !== "string") {
    return Response.json(
      { error: "Expected { source: string, from: string, to: string }." },
      { status: 400 },
    );
  }

  const convert = getConverter(from, to);
  if (!convert) {
    return Response.json(
      { error: `No converter for ${from} → ${to}.` },
      { status: 404 },
    );
  }

  const result = convert(source);
  return Response.json(result);
}
