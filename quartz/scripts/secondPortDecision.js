// Decide from observed evidence only. Absence of evidence is not availability.
function decide({id, server, record, docker, serverIds=[], sockets, reserved}) {
  const base = 10000 + Number(id), target = base + 66;
  if (!Number.isSafeInteger(Number(id)) || target > 65535) return {ok:false, reason:'Invalid port.'};
  if (server.adminServer === true && server.staffClone !== true && server.geyserProbe !== true) return {ok:false, reason:'This server uses custom port settings.'};
  if (server.differentGeyserPort === 2) return {ok:true, alreadySelected:true, target};
  if (!record || record.error || record.installed?.geyser !== 'detected') return {ok:false, reason:'Geyser installation could not be confirmed.'};
  const key = server.software === 'velocity' ? 'geyserVelocity' : 'geyserSpigot';
  if (record.configured?.[key]?.status !== 'configured' || record.configured[key].port !== base)
    return {ok:false, reason:'The current shared Geyser port could not be confirmed.'};
  if (reserved?.sftpPort === target) return {ok:false, reason:'This port is reserved for file access. Contact support.'};
  if (serverIds.some(other => String(other) !== String(id) && [0,33,66].some(offset => 10000 + Number(other) + offset === target)))
    return {ok:false, reason:'This port is reserved by another server. Contact support.'};
  if (!docker || docker.status !== 'ok' || docker.truncated || docker.malformed)
    return {ok:false, reason:'Port mappings could not be checked.'};
  if (docker.mappings.some(m => m.hostPort === target && m.serverId !== String(id)))
    return {ok:false, reason:'The additional port is already mapped by another service.'};
  const own = docker.mappings.filter(m => m.serverId === String(id) && m.hostPort === target);
  if (record.state === 'false') {
    if (sockets?.sockets?.some(s => s.port === target))
      return {ok:false, reason:'A local service is using the additional port. Contact support.'};
    // Docker binds both ports again on start. A host conflict makes the start
    // fail instead of redirecting traffic to another server.
    if (own.length) return {ok:false, reason:'The server state and port mappings disagree.'};
  } else if (record.state !== 'true' || !['tcp','udp'].every(protocol => own.some(m => m.protocol === protocol && m.containerPort === target))) {
    return {ok:false, reason:'Both additional port mappings could not be confirmed. Wait for the server to finish starting.'};
  }
  for (const k of ['voice','dynmap','bluemap']) {
    const installed = record.installed?.[k];
    const configured = record.configured?.[k];
    if (installed === 'unknown' || (installed === 'detected' && configured?.status !== 'configured'))
      return {ok:false, reason:`${k} port use could not be confirmed.`};
    if (installed === 'detected' && configured.port === target && k === 'voice')
      return {ok:false, reason:'Simple Voice Chat already uses the Bedrock port.'};
  }
  return {ok:true, target};
}
module.exports = {decide};
