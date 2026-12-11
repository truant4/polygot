/**
 * GET /api/languages  →  { languages, pairs }
 *
 * Serializes the single source of truth (the catalog + the registry). The UI
 * and any external client read supported pairs from here, so adding a language
 * lights it up everywhere at once.
 */
import { listLanguages, supportedPairs } from "@/lib/core/registry";

export function GET() {
  return Response.json({
    languages: listLanguages().map((l) => ({
      id: l.id,
      label: l.label,
      category: l.category,
    })),
    pairs: supportedPairs(),
  });
}
