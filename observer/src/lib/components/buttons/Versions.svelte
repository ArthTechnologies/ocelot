<script lang="ts">
  import { browser } from "$app/environment";
  import { ArrowDownCircle } from "lucide-svelte";
  import { t } from "$lib/scripts/i18n";
  import { apiurl, getServer, updateServer } from "../../scripts/req";
  import { crossesWorldFormatBoundary } from "$lib/scripts/worldFormat";
  import ReadinessList, {
    buildRows,
    geyserStatus,
    isBlocked,
    needsAck,
    type Row,
    type Status,
  } from "../ui/ReadinessList.svelte";

  let version = "";
  let serverAddons: string[] = [];
  let serverVersion = "";
  let serverSoftware = "";
  let jarsList: string[] = [];
  let hasGeyser = false;
  let geyser: Status | null = null;
  let rows: Row[] = [];
  let ack = false;
  let updateReady = false;
  // Bumped on each check so a slow Geyser answer for an earlier pick is ignored.
  let checkId = 0;
  if (browser) serverSoftware = localStorage.getItem("serverSoftware") || "";

  function update() {
    if (updateReady && browser) {
      updateServer(Number(localStorage.getItem("serverID")), version);
    }
  }

  function refreshRows() {
    if (!version) return;
    rows = buildRows({
      software: serverSoftware,
      version,
      jars: jarsList,
      addons: serverAddons,
      geyser,
      worldFormatDowngrade: crossesWorldFormatBoundary(serverVersion, version),
      worldFormatLabel: $t("readiness.worldFormat"),
    });
    updateReady = !isBlocked(rows) && (!needsAck(rows) || ack);
  }
  $: ack, refreshRows();

  export async function checkV() {
    const dropdown = document.getElementById("versionDropdown") as HTMLSelectElement | null;
    if (!dropdown || !dropdown.value) return;
    version = dropdown.value;
    serverVersion = localStorage.getItem("serverVersion") || "";
    // serverAddons is stored as `addons.toString()`, so "" means none.
    serverAddons = (localStorage.getItem("serverAddons") || "").split(",").filter((a) => a !== "");
    ack = false;
    geyser = hasGeyser ? "unknown" : null;
    refreshRows();
    if (hasGeyser) {
      const mine = ++checkId;
      const status = await geyserStatus(serverSoftware, version);
      if (mine == checkId) {
        geyser = status;
        refreshRows();
      }
    }
  }

  async function onclick() {
    if (!browser) return;
    serverVersion = localStorage.getItem("serverVersion") || "";
    serverSoftware = localStorage.getItem("serverSoftware") || "";
    const id = localStorage.getItem("serverID");
    hasGeyser = false;
    if (id && ["paper", "spigot"].includes(serverSoftware.toLowerCase())) {
      const server = await getServer(Number(id));
      hasGeyser = !!(server && server.specialPlugins && server.specialPlugins.includes("geyser"));
    }
    const x = await fetch(apiurl + "info/jars").then((r) => r.json());
    jarsList = x;
    let html = "";
    for (const jar of jarsList) {
      const match = jar.match(/^([a-zA-Z]+)-(\d+(?:\.\d+)*)-(\w+)\.(jar|zip)$/);
      if (!match || match[4] != "jar") continue;
      if (match[1] == serverSoftware.toLowerCase() && match[2] != serverVersion) {
        html += "<option value=" + match[2] + ">" + match[2] + "</option>";
      }
    }
    const dropdown = document.getElementById("versionDropdown");
    if (dropdown) dropdown.innerHTML = html;
    checkV();
  }
</script>

{#if serverSoftware != "Forge"}
  <label
    for="versionsmodal"
    style="margin:0rem;"
    class="btn btn-outline btn-ms "
    on:click={onclick}
    ><ArrowDownCircle size=20 />
    {$t("button.versions")}</label
  >

  <!-- Put this part before </body> tag -->
  <input
    type="checkbox"
    id="versionsmodal"
    style="margin:0rem;"
    class="modal-toggle"
  />
  <div class="modal" style="margin:0rem;">
    <div class="modal-box bg-opacity-95 backdrop-blur relative">
      <label
        for="versionsmodal"
        style="margin:0rem;"
        class="btn btn-neutral btn-sm btn-circle absolute right-2 top-2"
        >✕</label
      >

      <h3 class="text-xl font-bold mb-2">{$t("versions.title")}</h3>
      <div class="form-control w-full max-w-xs">
        <label class="label">{$t("versions.l.pickVersion")}</label>
        <select
          class="select select-bordered"
          id="versionDropdown"
          on:change={checkV}
        >
          <option disabled selected>Loading...</option>
        </select>
      </div>
      <ReadinessList {rows} />
      {#if !isBlocked(rows) && needsAck(rows)}
        <label class="flex items-center gap-2 cursor-pointer my-2 text-sm">
          <input type="checkbox" class="checkbox checkbox-sm" bind:checked={ack} />
          {$t("readiness.updateAnyway")}
        </label>
      {/if}
      <div class="flex justify-end mt-3">
        {#if updateReady}
          <label
            on:click={update}
            for="versionsmodal"
            style="margin:0rem;"
            id="confirmBtn"
            class="btn btn-neutral">{$t("versions.title")}</label
          >
        {:else}
          <label
            style="margin:0rem;"
            id="confirmBtn"
            class="btn btn-disabled">{$t("versions.title")}</label
          >
        {/if}
      </div>
    </div>
  </div>
{/if}
