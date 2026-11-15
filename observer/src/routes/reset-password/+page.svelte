<script lang="ts">
  import { browser } from "$app/environment";
  import { t } from "$lib/scripts/i18n";

  import { ArrowLeft } from "lucide-svelte";
  import { nodeAuthRequest, nodeName, NodeUnavailableError, resetFailureMessage } from "$lib/scripts/nodeAuthRequest.js";
  import { alert } from "$lib/scripts/utils";
    import SignedOutNav from "$lib/components/layout/SignedOutNav.svelte";
  let mode = "solo";
  let backurl = "/login";
  if (browser) {
    if (localStorage.getItem("mode")) {
      mode = localStorage.getItem("mode") || mode;
    }

    fetch("/api/nodeInfo")
      .then((res) => res.json())
      .then((data) => {
        if (!Array.isArray(data)) throw new Error("Locations unavailable");
        const select = document.getElementById("locationSelect") as HTMLSelectElement;
        select.innerHTML = "";
        data.forEach((node) => {
          if (typeof node[0] !== "string") return;
          const option = document.createElement("option");
          option.value = node[0].endsWith("/") ? node[0] : node[0] + "/";
          option.textContent = nodeName(option.value);
          if (option.value === localStorage.getItem("userNode")) option.selected = true;
          select.appendChild(option);
        });
      }).catch(() => {
        alert("Could not load server locations. Please try again.");
      });
  }
  async function reset() {
    let email = (document.getElementById("email") as HTMLInputElement | null)?.value || "";
    let day = (document.getElementById("day") as HTMLInputElement | null)?.value || "";
    let month = (document.getElementById("month") as HTMLInputElement | null)?.value || "";
    let year = (document.getElementById("year") as HTMLInputElement | null)?.value || "";
    //turn into unix date
    let created = new Date(`${year}-${month}-${day}`).getTime() / 1000;
    let password = (document.getElementById("password") as HTMLInputElement | null)?.value || "";
    let confPassword = (document.getElementById("confirmPassword") as HTMLInputElement | null)?.value || "";
    const select = document.getElementById("locationSelect") as HTMLSelectElement;
    if (!select || select.selectedIndex < 0 || select.options[select.selectedIndex].disabled) {
      alert("Please select a server location."); return;
    }
    const reseturl = select.value;
    if (password != confPassword) {
      alert($t("alert.passwordsDontMatch"));
    } else {
      try {
        const query = new URLSearchParams({ email, created: String(created) });
        const data = await nodeAuthRequest(reseturl, "accounts/email/resetPassword?" + query, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password, confPassword }),
        });
        if (data.success === true) {
          alert($t("alert.passwordResetSuccess"), "success");
          window.location.href = "/login";
        } else {
          const message = resetFailureMessage(data, $t);
          if (message === null) throw new NodeUnavailableError(reseturl);
          alert(message);
        }
      } catch (error) {
        alert(error instanceof NodeUnavailableError ? error.message : "Something went wrong. Please try again.");
      }
    }
  }

  //if url has "?backurl=...", set backurl to that
  if (browser) {
    if (window.location.href.includes("?backurl=")) {
      backurl = window.location.href.split("?backurl=")[1];
      //remove the backurl from the url
      window.history.replaceState({}, document.title, "/reset-password");
    }
  }
</script>

<SignedOutNav navType="welcome" />

<div class="hero min-h-screen">
  <div class="hero-content flex flex-col place-items-start">
    <a href={backurl} class="btn btn-sm btn-ghost"
      ><ArrowLeft />
      <p class="ml-1.5">{$t("button.back")}</p></a
    >
    <div
      class="bg-base-200 rounded-box w-full max-w-3xl p-5 border-4 border-base-300"
    >
      <p class="font-bold">{$t("account.resetPassword.title")}</p>
      <p class="text-gray-500">
        {$t("account.resetPassword.desc")}
      </p>
      <div class="flex flex-col mt-2">
        <label for="email " class="font-bold">{$t("email")}</label>
        <input id="email" class="input input-bordered" type="text" />
      </div>
      {#if mode !== "solo"}
        <div class="flex flex-col mt-2">
          <label for="email " class="font-bold"
            >Date when you first subscribed (Look in your emails)</label
          >
        <div class="flex gap-2 mt-1">
          <div class="flex flex-col">
            <label for="day" class="text-sm text-gray-500">Day</label>
            <input id="day" class="input input-bordered w-16" type="text" placeholder="1" />
          </div>
          <div class="flex flex-col">
            <label for="month" class="text-sm text-gray-500">Month</label>
            <input id="month" class="input input-bordered w-16" type="text" placeholder="2"/>
          </div>
          <div class="flex flex-col">
            <label for="year" class="text-sm text-gray-500">Year</label>
            <input id="year" class="input input-bordered w-24" type="text" placeholder="2030" />
          </div>
        </div>
        </div>
      {/if}

      <div class="flex flex-col mt-2">
        <label for="password " class="font-bold"
          >Select Location</label
        >
        <select id="locationSelect" class="select select-bordered w-full">
          <option disabled selected>Loading...</option>
        </select>
      </div>
      <div class="flex flex-col mt-2">
        <label for="password " class="font-bold"
          >{$t("account.resetPassword.l.newPassword")}</label
        >
        <input id="password" class="input input-bordered" type="password" />
      </div>
      <div class="flex flex-col mt-2">
        <label for="confirmPassword " class="font-bold"
          >{$t("account.resetPassword.l.confirmPassword")}</label
        >
        <input
          id="confirmPassword"
          class="input input-bordered"
          type="password"
        />
      </div>
      <button on:click={reset} class="btn btn-secondary mt-5"
        >{$t("account.button.resetPassword")}</button
      >
    </div>
  </div>
</div>
