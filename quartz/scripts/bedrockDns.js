// Reconcile only after the running Geyser process reports its actual UDP port.
function create({config, security, readServer, isCurrent, schedule=setTimeout, log=console.error}) {
  const generations = new Map(), tails = new Map(), activePorts = new Map(), queues = new Map();
  function enqueue(id, port, generation) {
    const previous = queues.get(id) || Promise.resolve();
    const current = previous.catch(() => {}).then(() => reconcile(id, port, generation));
    queues.set(id, current);
    current.finally(() => { if (queues.get(id) === current) queues.delete(id); });
    return current;
  }
  function start(id) { id=String(id); generations.set(id,(generations.get(id)||0)+1); tails.delete(id); activePorts.delete(id); }
  async function reconcile(id, port, generation) {
    if (generations.get(id)!==generation || activePorts.get(id)!==port || !isCurrent(id)) return;
    try {
    const server=readServer(id), name=server?.subdomain;
    if (!name || !security.isSafeDnsLabel(name) || !security.isSafeDnsLabel(config.address?.split('.')[0] || '')) return;
    const url=`https://api.cloudflare.com/client/v4/zones/${config.cloudflareZone}/dns_records`;
    const headers={'X-Auth-Email':config.cloudflareEmail,'X-Auth-Key':config.cloudflareKey};
    const address = String(config.address || '').split('.').slice(-2).join('.');
    if (address.split('.').length !== 2 || !address.split('.').every(security.isSafeDnsLabel)) return;
    const fqdn=`_minecraft._udp.${name}.${address}`;
      const found=await security.curlGetJSON(`${url}?${new URLSearchParams({type:'SRV',name:fqdn})}`,headers);
      if (!found?.success || !Array.isArray(found.result) || found.result.length!==1) throw Error('DNS record unavailable');
      const record=found.result[0];
      if (record.name!==fqdn || !/^[a-f0-9]+$/i.test(record.id) || !record.data || record.type!=='SRV') throw Error('Unexpected DNS record');
      if (Number(record.data.port)===port) return;
      if (generations.get(id)!==generation || activePorts.get(id)!==port || !isCurrent(id) || readServer(id)?.subdomain !== name) return;
      const result=await security.curlPatchJSON(`${url}/${record.id}`,headers,{data:{...record.data,port}});
      if (!result?.success) throw Error('DNS update failed');
    } catch (err) {
      log(`Bedrock DNS update for server ${id} failed; retrying.`);
      const timer=schedule(()=>enqueue(id,port,generation),60000);
      if (timer && typeof timer.unref==='function') timer.unref();
    }
  }
  function observe(id,chunk) {
    id=String(id); const text=(tails.get(id)||'')+String(chunk); const lines=text.split(/\r?\n/);
    tails.set(id,lines.pop().slice(-4096));
    for (const line of lines) {
      // Geyser emits either a suppressed-address form or host:port.
      const plain = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
      const m=plain.match(/Started Geyser on (?:UDP port |(?:\[[0-9a-f:.]+\]|[0-9a-z.-]+):)(\d{1,5})\s*$/i);
      const port=m && Number(m[1]);
      if (port>0 && port<=65535) { activePorts.set(id, port); void enqueue(id,port,generations.get(id)); }
    }
  }
  function subdomainClaimed(id) { id=String(id); const port=activePorts.get(id); if (port) void enqueue(id,port,generations.get(id)); }
  return {start,observe,reconcile,subdomainClaimed};
}
module.exports={create};
