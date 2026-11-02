<script lang="ts">
  import { apiurl } from "$lib/scripts/req";
  import { goto } from "$app/navigation";
  import { onMount } from "svelte";

  onMount(async () => {
    let reservedId = localStorage.getItem("reservedId");

    fetch(apiurl + "server/claim/" + reservedId, {
      method: "GET",
    })
      .then((response) => response.json())
      .then((data) => {
        if (!(data.msg || "").includes("Success")) {
          //alert(data.msg, "error");
        }
        // The server-creation page reports the selected source.
        goto("/newserver?fromSubscription=true");
      })
      .catch(() => {
        // Claim failed — still redirect so user isn't stuck
        goto("/newserver?fromSubscription=true");
      });
  });
</script>
