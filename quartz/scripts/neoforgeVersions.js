// NeoForge switched to <Minecraft version>.<build> in 26.1.
function parseNeoForgeVersion(version) {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(-beta|-alpha)?$/.exec(version);
    if (!match) return null; // Ignore snapshots and special April Fools builds.
    const [, major, minor, patch, build, suffix] = match;
    let minecraftVersion;
    if (Number(major) >= 26 && build !== undefined) {
        minecraftVersion = `${major}.${minor}${Number(patch) === 0 ? "" : `.${patch}`}`;
    } else if (Number(major) >= 20 && Number(major) < 26 && build === undefined) {
        minecraftVersion = `1.${major}${Number(minor) === 0 ? "" : `.${minor}`}`;
    } else {
        return null;
    }
    return { version, minecraftVersion, channel: suffix ? suffix.slice(1) : "release",
        build: Number(build === undefined ? patch : build) };
}

function selectNeoForgeVersions(versions) {
    const latest = new Map();
    for (const version of versions) {
        const parsed = parseNeoForgeVersion(version);
        if (!parsed) continue;
        const key = `${parsed.minecraftVersion}-${parsed.channel}`;
        if (!latest.has(key) || parsed.build > latest.get(key).build) latest.set(key, parsed);
    }
    return [...latest.values()];
}

module.exports = { parseNeoForgeVersion, selectNeoForgeVersions };
