<script lang="ts">
  import { onMount } from 'svelte';
  import { env } from '$env/dynamic/public';
  import { goto } from '$app/navigation';
  import { normalizeNode, trustedCloneTarget, selectClone } from '$lib/scripts/cloneAccess.mjs';

  let status = 'Checking clone link…';
  let target: ReturnType<typeof trustedCloneTarget> = null;
  let canSignIn = false;

  onMount(async () => {
    const trusted = [env.PUBLIC_API_URL, localStorage.getItem('userNode')];
    try {
      const response = await fetch('/api/nodeInfo/list');
      if (response.ok) {
        const nodes = await response.json();
        if (Array.isArray(nodes)) trusted.push(...nodes);
      }
    } catch { /* A configured/current node still works during monitor downtime. */ }
    target = trustedCloneTarget(window.location.search, trusted);
    if (!target) {
      status = 'This clone link does not identify a registered node.';
      return;
    }
    const token = localStorage.getItem('token');
    const username = localStorage.getItem('accountEmail');
    if (!token || !username || normalizeNode(localStorage.getItem('userNode') || env.PUBLIC_API_URL) !== target.userNode) {
      status = 'Sign in as an administrator on ' + new URL(target.userNode).hostname + ' to open this clone.';
      canSignIn = true;
      return;
    }
    try {
      const response = await fetch(target.userNode + 'server/' + target.cloneId + '/clone/claim', {
        method: 'POST', headers: { username, token, 'Content-Type': 'application/json' }, body: '{}',
      });
      const data = await response.json();
      if (!response.ok) {
        status = data.msg || 'Could not open the clone.';
        canSignIn = response.status === 401 || response.status === 403;
        return;
      }
      // A fresh full navigation initializes the ordinary page and sidebar
      // against the verified node and the same server selection as a card click.
      window.location.assign(selectClone(localStorage, data.server));
    } catch { status = 'Could not reach the node. Reopen this link to retry.'; }
  });
  function signIn() {
    if (!target) return;
    localStorage.setItem('pendingCloneAccess', target.path);
    // Explicit human sign-in: never forward credentials from another node.
    for (const key of ['token', 'accountEmail', 'accountId', 'loggedIn', 'serverNodes']) localStorage.removeItem(key);
    localStorage.setItem('userNode', target.userNode);
    goto('/login');
  }
</script>
<div class="min-h-screen flex flex-col gap-4 items-center justify-center p-6">
  <p>{status}</p>
  {#if canSignIn}<button class="btn btn-primary" on:click={signIn}>Sign in on this node</button>{/if}
</div>
