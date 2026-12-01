<script lang="ts">
  import { browser } from "$app/environment";
  import {
    apiurl,
    getMods,
    usingOcelot,
    getServerNode,
  } from "$lib/scripts/req";
  import { t } from "$lib/scripts/i18n";

  import { ChevronUp, Clock, Trash2 } from "lucide-svelte";
    import ManagePlugin from "$lib/components/ui/ManagePlugin.svelte";
    import AddPlugin from "./AddPlugin.svelte";
  let portInfo = null;
  let portError = "";
  let migrationMessage = "";
  let migrating = false;
  function portUse(port) {
    const uses = [];
    for (const [name, key, configKeys] of [
      ["Geyser", "geyser", ["geyserSpigot", "geyserVelocity"]],
      ["Simple Voice Chat", "voice", ["voice"]],
      ["Dynmap", "dynmap", ["dynmap"]], ["BlueMap", "bluemap", ["bluemap"]],
    ]) {
      if (portInfo.installed[key] === "detected" && configKeys.some(k => portInfo.configured[k]?.status === "configured" && portInfo.configured[k].port === port)) uses.push(name);
    }
    return uses.length ? `Used by ${uses.join(", ")}` : "Availability unknown";
  }
  async function migrateBedrock() {
    if (!confirm("Move Bedrock to the second port? Restart the server to apply it. Bedrock players must use the new port; the Java address stays the same.")) return;
    migrating = true;
    const id = localStorage.getItem("serverID");
    const base = usingOcelot ? getServerNode(Number(id)) : apiurl;
    try {
      const response = await fetch(`${base}server/${id}/migrate-bedrock-port`, { method:"POST", headers:{token:localStorage.getItem("token"),username:localStorage.getItem("accountEmail")} });
      const result = await response.json();
      migrationMessage = result.msg;
      if (response.ok) await loadPorts();
    } catch (_) { migrationMessage = "Could not save the change. Please try again."; }
    migrating = false;
  }
  async function loadPorts() {
    const id = localStorage.getItem("serverID");
    const base = usingOcelot ? getServerNode(Number(id)) : apiurl;
    try {
      const response = await fetch(`${base}server/${id}/port-usage`, { headers: {
        token: localStorage.getItem("token"), username: localStorage.getItem("accountEmail")
      }});
      if (!response.ok) throw new Error("Port information is unavailable.");
      portInfo = await response.json();
    } catch (_) { portError = "Port information is unavailable."; }
  }
  if (browser) loadPorts();
  let promise;
  let res = { mods: [] };
  let query = "";
  if (browser) {
    //run search upon the "refresh" event
    document.addEventListener("refresh", function () {
      setTimeout(function () {
        search();
      }, 50);
    });
  }
  export function search() {
    console.log("searching" + query);

    if (browser) {
      let id = localStorage.getItem("serverID");

      setTimeout(function () {
        promise = getMods(id, "plugins").then((response) => {
          res = response;
          for (let i in res.mods) {
            res.mods[i].time = new Date(res.mods[i].date).toLocaleString();
            if (res.mods[i].platform == "lr") {
              res.mods[i].icon_url = "https://cdn.modrinth.com/data/"+res.mods[i].id+"/icon.png";
            }
            //this helps sort this alphabetically
            for (let j in res.mods) {
              if (res.mods[i].name < res.mods[j].name) {
                let temp = res.mods[i];
                res.mods[i] = res.mods[j];
                res.mods[j] = temp;
              }
            }
          }
          console.log(res);
        });
      }, 1);
    }
  }
  search();
  function del(filename) {
    //tell upstream component to refresh
    const event = new CustomEvent("refresh");
    document.dispatchEvent(event);

    let serverId = "";
    if (browser) {
      serverId = localStorage.getItem("serverID");
    }

    let baseurl = apiurl;
    if (usingOcelot) baseurl = getServerNode(id);
    const url = baseurl + "server/" + serverId + "/files/delete/plugins*" + filename;

    fetch(url, {
      method: "POST",
      headers: {
        token: localStorage.getItem("token"),
        username: localStorage.getItem("accountEmail"),
      },
    });
  }
</script>


  <div
    class="bg-base-300 rounded-xl px-4 py-3 shadow-xl neutralGradietStroke w-full space-y-2 min-h-[30rem] flex flex-col"
  >

<div class="rounded-lg bg-base-200 p-3 text-sm space-y-1">
  <p class="font-semibold">Additional ports</p>
  {#if portInfo}
    <p>Extra port 1: {portInfo.expectedLaunch.voiceUdp} (TCP and UDP) — {portUse(portInfo.expectedLaunch.voiceUdp)}.</p>
    <p>Extra port 2: {portInfo.expectedLaunch.mapTcp} (TCP and UDP) — {portUse(portInfo.expectedLaunch.mapTcp)}.</p>
    {#each [["Geyser", "geyser", "geyserSpigot", "geyserVelocity"], ["Simple Voice Chat", "voice", "voice"], ["Dynmap", "dynmap", "dynmap"], ["BlueMap", "bluemap", "bluemap"]] as item}
      {#if portInfo.installed[item[1]] !== "not_detected"}
        <p>{item[0]}: {portInfo.installed[item[1]] === "unknown" ? "installation unknown" :
          (portInfo.configured[item[2]]?.status === "configured" ? `configured port ${portInfo.configured[item[2]].port}` :
          (item[3] && portInfo.configured[item[3]]?.status === "configured" ? `configured port ${portInfo.configured[item[3]].port}` : "port unknown"))}</p>
      {/if}
    {/each}
    {#if portInfo.installed.geyser === "detected" && (portInfo.configured.geyserSpigot?.port === Number(localStorage.getItem("serverID")) + 10000 || portInfo.configured.geyserVelocity?.port === Number(localStorage.getItem("serverID")) + 10000)}
      <p>Move Bedrock to port {portInfo.expectedLaunch.mapTcp}. Restart the server after saving. Bedrock players must use the new port.</p>
      <button class="btn btn-sm btn-primary" disabled={migrating} on:click={migrateBedrock}>Move Bedrock to extra port 2</button>
    {/if}
    {#if migrationMessage}<p role="status">{migrationMessage}</p>{/if}
    <p class="text-base-content/70">{portInfo.note} A port shown here is not confirmed free.</p>
  {:else if portError}<p>{portError}</p>{:else}<p>Checking ports…</p>{/if}
</div>

<div class="flex justify-between items-center">
    <p class="font-ubuntu text-gray-200 text-lg ml-1">Installed Plugins</p>
  <AddPlugin />
</div>


    <div class="space-y-2 flex-1 overflow-y-auto">
      {#await promise}
        <div class="flex flex-col">
          <div
            class="flex items-center justify-between bg-base-200 rounded-t-lg w-full h-[2.75rem] pr-3 py-2 pl-2.5 space-x-1"
          >
            <div class="flex items-center space-x-1">
              <div
                class="bg-slate-700 rounded-lg w-[13rem] h-[1.5rem] animate-pulse"
              />
              <div
                class="bg-slate-700 rounded-lg w-[1.5rem] h-[1.5rem] animate-pulse"
              />
            </div>
            <div class="flex space-x-1 items-center">
              <div
                class="bg-slate-700 rounded-lg w-[13rem] h-[1.75rem] animate-pulse hidden sm:block"
              />
              <button class="btn btn-xs btn-disabled animate-pulse"
                ><ChevronUp /></button
              >
            </div>
          </div>
          <div
            class="h-[4.5rem] bg-base-100 rounded-b-lg px-3 pt-[1.125rem] pb-[.75rem] flex flex-col justify-between"
          >
            <div class="flex space-x-1 items-end">
              <div class="bg-slate-700 rounded-lg w-[5rem] h-4 animate-pulse" />
              <div class="bg-slate-700 rounded-lg w-[6rem] h-3 animate-pulse" />
            </div>
            <div
              class="bg-slate-700 rounded-lg w-[13rem] h-3.5 animate-pulse"
            />
          </div>
        </div>
      {:then}
        {#each res.mods as mod}
          {#if mod.id != undefined}
            <ManagePlugin
              name={mod.name.split(".disabled")[0]}
              id={mod.id}
              platform={mod.platform}
              filename={mod.filename.split(".disabled")[0]}
              date={mod.date}
              modtype="plugin"
              disabled={mod.filename.includes(".disabled")}
              icon={mod.icon_url}
            />
          {:else}
            <div class="px-3 py-2 rounded-lg bg-base-200 flex justify-between">
              <div class="flex items-center space-x-1 break-all">
                <p>{mod.filename}</p>
                <button
                  on:click={() => {
                    del(mod.filename);
                  }}
                  class="btn btn-xs btn-error mt-0.5 btn-square"
                >
                  <Trash2 size="15" /></button
                >
              </div>
              <div
                class="bg-base-100 flex px-2 py-1 rounded-md place-items-center text-sm w-[13rem]"
              >
                <Clock size="16" class="mr-1.5" />
                {mod.time}
              </div>
            </div>
          {/if}
        {/each}
      {/await}
    </div>

</div>