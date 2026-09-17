# Mycelium

Mycelium is the MCP system that lets agents investigate and solve customer issues. These short experiences record practical lessons for future investigations. The goal is that every customer issue should be solveable in just 2 steps from the human's perspective, tickets in here are examples of how it can take way many more back and forths and what to learn to avoid that and get it closer to the 2 step ideal.

## A software switch can also be a world-format downgrade — ticket #586
[September 16 2026]
Wyvri's NeoForge startup failure initially looked like leftover Paper data packs, but inspection found a 26.1-format world being opened by Minecraft 1.21.1, with terrain and player files still present. The original world-generation settings also existed in Paper's newer location, so recovery should start with a complete backup and a migration of a copy to a matching NeoForge version, rather than asking the customer to discard their world. The JAR scraper compounded the problem by labeling year-based NeoForge releases as `1.26.x` and dropping the Minecraft hotfix number, making a filename lookup misleading about which installers were available. Check the actual world layout and loader version mapping before recommending a reset, and warn customers before a version change crosses the world-format boundary; recovery for this ticket has not yet been boot-tested.
