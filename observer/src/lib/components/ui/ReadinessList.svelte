<script context="module" lang="ts">
  import { apiurl } from "$lib/scripts/req";

  // ready: works on the target. notready: doesn't. unknown: no data yet.
  export type Status = "ready" | "notready" | "unknown";
  export type Row = {
    name: string;
    img?: string;
    status: Status;
    experimental?: boolean;
    // A not-ready row that stops the update, rather than one the user may accept.
    blocks?: boolean;
  };

  // /info/jars normalises every filename to software-version-variant.ext
  const JAR_NAME = /^([a-zA-Z]+)-(\d+(?:\.\d+)*)-(\w+)\.(jar|zip)$/;

  // The variant (release, beta, alpha...) of the jar for software at version,
  // or "" when there is none.
  export function jarVariant(jars: string[], software: string, version: string) {
    for (const file of jars) {
      const match = file.match(JAR_NAME);
      if (match && match[1] == software.toLowerCase() && match[2] == version && match[4] == "jar") {
        return match[3];
      }
    }
    return "";
  }

  // Every row for moving a server to `version`. Each worldgen mod needs its own
  // zip for that version; one present zip must not stand in for the others.
  export function buildRows(opts: {
    software: string;
    version: string;
    jars: string[];
    addons: string[];
    geyser?: Status | null;
    worldFormatDowngrade?: boolean;
    worldFormatLabel?: string;
  }): Row[] {
    const software = opts.software || "";
    const variant = jarVariant(opts.jars, software, opts.version);
    const rows: Row[] = [
      {
        name: software.charAt(0).toUpperCase() + software.slice(1) + " " + opts.version,
        status: variant ? "ready" : "notready",
        experimental: variant != "" && variant != "release",
        blocks: true,
      },
    ];
    if (opts.geyser) {
      rows.push({ name: "Geyser", img: "/images/geyser.webp", status: opts.geyser == "unknown" && software.toLowerCase() == "paper" && rows[0].experimental
        ? "notready" : opts.geyser });
    }
    for (const addon of opts.addons) {
      rows.push({
        name: addon.charAt(0).toUpperCase() + addon.slice(1),
        img: "/images/" + addon + ".webp",
        status: opts.jars.some((jar) => jar.startsWith(addon.toLowerCase() + "-" + opts.version + "-"))
          ? "ready"
          : "notready",
        blocks: true,
      });
    }
    if (opts.worldFormatDowngrade) {
      rows.push({ name: opts.worldFormatLabel || "World format", status: "notready" });
    }
    return rows;
  }

  export const isBlocked = (rows: Row[]) => rows.some((r) => r.blocks && r.status == "notready");
  // Things the user can accept with "Update anyway". Unknown is neutral.
  export const needsAck = (rows: Row[]) =>
    rows.some((r) => r.experimental || (!r.blocks && r.status == "notready"));

  // What the panel has seen the current Geyser build do on this version.
  // Only asked for servers that have Geyser installed.
  export async function geyserStatus(software: string, version: string): Promise<Status> {
    try {
      const res = await fetch(
        apiurl + "info/geyser?software=" + encodeURIComponent(software.toLowerCase()) +
          "&version=" + encodeURIComponent(version)
      );
      const data = await res.json();
      return data.status == "ready" || data.status == "notready" ? data.status : "unknown";
    } catch {
      return "unknown";
    }
  }
</script>

<script lang="ts">
  import { Check, X, HelpCircle, Server } from "lucide-svelte";
  import { t } from "$lib/scripts/i18n";

  export let rows: Row[] = [];
</script>

<div class="flex flex-col gap-1.5 my-3">
  {#each rows as row}
    <div class="bg-base-200 rounded-xl px-3 py-2 flex items-center gap-3">
      {#if row.img}
        <img src={row.img} alt="" class="w-9 h-9 rounded-lg object-cover flex-shrink-0" />
      {:else}
        <div class="w-9 h-9 rounded-lg bg-base-300 grid place-items-center flex-shrink-0">
          <Server size={18} />
        </div>
      {/if}
      <span class="font-semibold flex-1 min-w-0 truncate">{row.name}</span>
      {#if row.experimental}
        <span class="badge badge-warning badge-sm font-bold whitespace-nowrap">{$t("readiness.experimental")}</span>
      {/if}
      {#if row.status == "ready"}
        <span class="badge badge-success badge-sm font-bold gap-1 whitespace-nowrap"><Check size={12} />{$t("readiness.ready")}</span>
      {:else if row.status == "notready"}
        <span class="badge {row.blocks ? 'badge-error' : 'badge-warning'} badge-sm font-bold gap-1 whitespace-nowrap"><X size={12} />{$t("readiness.notReady")}</span>
      {:else}
        <span class="badge badge-ghost badge-sm font-bold gap-1 whitespace-nowrap"><HelpCircle size={12} />{$t("readiness.unknown")}</span>
      {/if}
    </div>
  {/each}
  {#if rows.some((row) => row.name === "Geyser" && row.status === "ready")}
    <p class="text-xs text-base-content/70">{$t("readiness.geyserStartupOnly")}</p>
  {/if}
</div>
