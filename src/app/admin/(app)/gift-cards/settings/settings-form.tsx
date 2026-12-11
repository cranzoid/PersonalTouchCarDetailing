"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { saveGiftCardSettingsAction } from "../actions";

const input = "rounded-lg border border-ink-600 bg-ink-950 px-3 py-2 text-sm text-white";

export function GiftCardSettingsForm({
  initial,
}: {
  initial: { salesOpen: boolean; presetDollars: number[]; minDollars: number; maxDollars: number; dailyLimitDollars: number };
}) {
  const router = useRouter();
  const [salesOpen, setSalesOpen] = useState(initial.salesOpen);
  const [presets, setPresets] = useState(initial.presetDollars.join(", "));
  const [min, setMin] = useState(String(initial.minDollars));
  const [max, setMax] = useState(String(initial.maxDollars));
  const [daily, setDaily] = useState(String(initial.dailyLimitDollars));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  async function save() {
    setBusy(true);
    setMessage(null);
    const res = await saveGiftCardSettingsAction({
      salesOpen,
      presetDollars: presets
        .split(/[,\s]+/)
        .filter(Boolean)
        .map((v) => Number(v.replace(/[$]/g, ""))),
      minDollars: Number(min),
      maxDollars: Number(max),
      dailyLimitDollars: Number(daily),
    });
    setBusy(false);
    setMessage(res.ok ? { tone: "ok", text: "Saved." } : { tone: "error", text: res.error });
    if (res.ok) router.refresh();
  }

  return (
    <div className="mt-6 space-y-5 rounded-xl border border-ink-800 p-5">
      <label className="flex items-start gap-3 text-sm text-ink-200">
        <input type="checkbox" className="mt-1" checked={salesOpen} onChange={(e) => setSalesOpen(e.target.checked)} />
        <span>
          <strong className="text-white">Sell gift cards on the website</strong>
          <span className="block text-xs text-ink-500">Off hides the purchase form. Cards already sold can still be spent and checked.</span>
        </span>
      </label>
      <label className="block text-xs text-ink-400">
        Suggested amounts (dollars, comma-separated)
        <input className={`${input} mt-1 block w-full`} value={presets} onChange={(e) => setPresets(e.target.value)} />
      </label>
      <div className="grid gap-4 sm:grid-cols-3">
        <label className="block text-xs text-ink-400">
          Smallest amount ($)
          <input className={`${input} mt-1 block w-full`} type="number" min="1" value={min} onChange={(e) => setMin(e.target.value)} />
        </label>
        <label className="block text-xs text-ink-400">
          Largest amount ($)
          <input className={`${input} mt-1 block w-full`} type="number" min="1" value={max} onChange={(e) => setMax(e.target.value)} />
        </label>
        <label className="block text-xs text-ink-400">
          Most one buyer can spend in 24h ($)
          <input className={`${input} mt-1 block w-full`} type="number" min="1" value={daily} onChange={(e) => setDaily(e.target.value)} />
        </label>
      </div>
      <p className="text-xs text-ink-500">
        The 24-hour limit slows down anyone testing stolen credit cards on gift cards. A real customer wanting more is asked to call.
      </p>
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={() => void save()}
          disabled={busy}
          className="rounded-lg bg-accent-400 px-5 py-2.5 text-sm font-semibold text-ink-950 hover:bg-accent-300 disabled:opacity-40"
        >
          Save
        </button>
        {message && (
          <p role={message.tone === "error" ? "alert" : "status"} className={`text-sm ${message.tone === "error" ? "text-red-300" : "text-emerald-300"}`}>
            {message.text}
          </p>
        )}
      </div>
    </div>
  );
}
