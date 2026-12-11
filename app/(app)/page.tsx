"use client";

import { useMemo, useState } from "react";
import CodePane from "@/components/CodePane";
import { getConverter, isSupported } from "@/lib/core/registry";
import { getSpec, LANGUAGES } from "@/lib/core/languages";
import { sampleFor } from "@/lib/samples";

export default function Page() {
  const [from, setFrom] = useState("c");
  const [to, setTo] = useState("python");
  // Pre-filled with the sample so a first-time visitor lands on a working
  // conversion (discovery); they overwrite it with their own code.
  const [source, setSource] = useState(() => sampleFor("c"));

  const supported = isSupported(from, to);

  // Conversion runs client-side on every change (instant). The same registry
  // powers POST /api/convert for programmatic callers.
  const { code: output, diagnostics } = useMemo(() => {
    const convert = getConverter(from, to);
    if (!convert) return { code: "", diagnostics: [] };
    return convert(source);
  }, [from, to, source]);

  return (
    <main className="flex flex-col px-4 py-6 sm:px-6 lg:px-8 md:h-full md:min-h-0 md:overflow-hidden">
      {/* Hidden from view but kept for the document outline / screen readers.
          The product name still shows in the browser tab (see app/layout.tsx). */}
      <h1 className="sr-only">Polyglot</h1>

      {!supported && (
        <div className="mb-4 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
          No converter for {LANGUAGES[from]?.label} → {LANGUAGES[to]?.label} yet.
          Add a frontend/backend and register the pair in{" "}
          <code>lib/core/registry.ts</code>.
        </div>
      )}

      <div className="grid md:min-h-0 md:flex-1 md:grid-cols-2 [&>:nth-child(2)]:border-t md:[&>:nth-child(2)]:border-l md:[&>:nth-child(2)]:border-t-0 [&>:nth-child(2)]:border-[color:var(--line)]">
        <CodePane
          langId={from}
          onLang={setFrom}
          langLabel="Source language"
          sublabel="input"
          value={source}
          editable
          onChange={setSource}
          placeholder="// paste or type your code — the conversion appears on the right"
        />
        <CodePane
          langId={to}
          onLang={setTo}
          langLabel="Target language"
          sublabel="output"
          value={supported ? output : ""}
          spec={getSpec(to)}
          copyable
        />
      </div>

      {diagnostics.length > 0 && (
        <ul className="mt-4 space-y-1 text-sm">
          {diagnostics.map((d, i) => (
            <li
              key={i}
              className={
                d.severity === "error"
                  ? "text-red-600 dark:text-red-400"
                  : "text-amber-600 dark:text-amber-400"
              }
            >
              {d.severity}: {d.message}
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
