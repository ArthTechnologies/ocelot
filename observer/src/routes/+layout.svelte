<script lang="ts">

  import "../app.css";
  import "$lib/styles/components.scss";
  import { browser, dev } from "$app/environment";

  import { onMount } from "svelte";
  import { afterNavigate, goto } from "$app/navigation";
  import { normalizeNode, trustedCloneTarget } from "$lib/scripts/cloneAccess.mjs";
  import { env } from "$env/dynamic/public";

  afterNavigate(() => {
    if (!browser || window.location.pathname !== "/" || !localStorage.getItem("token")) return;
    const pending = localStorage.getItem("pendingCloneAccess");
    if (!pending || !pending.startsWith("/clone-access?")) return;
    const node = normalizeNode(localStorage.getItem("userNode") || env.PUBLIC_API_URL);
    const target = trustedCloneTarget(pending.split("?")[1], [node]);
    if (target) goto(target.path);
  });
  import { themeChange } from "theme-change";
  import Alert from "$lib/components/ui/Alert.svelte";

  onMount(() => {
    themeChange(false);
    // 👆 false parameter is required for svelte
  });
  // will break if not used here
</script>

<slot />
