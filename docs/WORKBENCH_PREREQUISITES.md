# Custom Item Workbench — Milestone 0 Prerequisites Freeze

Frozen on: `2026-12-20` (offline, read-only inspection; Isaac closed; no game files, saves, or `.env` touched).  
Reference plan: `docs/CUSTOM_ITEM_WORKBENCH_PLAN.md` (Milestone 0: Freeze prerequisites).

## 1. Lua Version Matrix

| Source | Reported Version | Evidence / Notes |
| --- | --- | --- |
| `.reference-repentogon/repentogon/lua/lua.h` | `Lua 5.3.3` (`LUA_VERSION_NUM 503`) | Legacy header in `.reference-repentogon` (commit `e2c5aecacbbb83bb5938cfa89c0a58b78e616a36`, dirty). Not what `CMakeLists.txt` compiles for the DLL. |
| `.reference-repentogon/libs/lua/lua.h` & `CMakeLists.txt` | `Lua 5.4.6` (`LUA_VERSION_NUM 504`) | `CMakeLists.txt` (lines 22, 59–62) includes `libs/lua` and compiles `libs/lua/*.c` into a shared library named `Lua5.3.3r.dll` to drop-in replace Isaac's vanilla DLL. |
| Installed vanilla `Lua5.3.3r.dll` | `Lua 5.3` | `C:\Program Files (x86)\Steam\steamapps\common\The Binding of Isaac Rebirth\Lua5.3.3r.dll` contains `Lua 5.3` strings. |
| Installed REPENTOGON `Lua5.3.3r.dll` | `Lua 5.4.6` | `C:\Program Files (x86)\Steam\steamapps\common\The Binding of Isaac Rebirth\Repentogon\Lua5.3.3r.dll` embeds `Lua 5.4.6  Copyright (C) 1994-2023 Lua.org, PUC-Rio`. |
| Installed `wasmoon` (`devDependency`) | `Lua 5.4` (`_VERSION`) | `wasmoon@1.16.0` (`package.json`: `"^1.16.0"`). Verified via `LuaFactory.createEngine().doString('return _VERSION')` -> `Lua 5.4`. |
| Live in-game `_VERSION` (REPENTOGON runtime) | **Pending live check** | `log.txt` does not log `_VERSION`. Must be confirmed in the REPENTOGON debug console on Save File 2 or 3 before pinning the offline validator in Milestone 4. |

**Note on plan baseline:** `docs/CUSTOM_ITEM_WORKBENCH_PLAN.md` (line 87) states that the checked-in REPENTOGON reference declares Lua 5.3.3. While `repentogon/lua/lua.h` does declare 5.3.3, the actual build target (`libs/lua` compiled as `Lua5.3.3r.dll`) and the installed `Repentogon\Lua5.3.3r.dll` both carry **Lua 5.4.6**, matching `wasmoon`'s `Lua 5.4` minor version. Live confirmation via `lua print(_VERSION)` is still required before locking Milestone 4's validator.

## 2. Detected Paths & Environment

Verified from `scripts/setup/detect.mjs`, read-only `node scripts/setup/cli.mjs inspect --json`, and read-only filesystem inspection:

- **Node.js**: `24.19.0` (meets `>=22.12.0`).
- **Isaac game directory**: `C:\Program Files (x86)\Steam\steamapps\common\The Binding of Isaac Rebirth`
  - Contains `isaac-ng.exe`, `Lua5.3.3r.dll`, `Lua5.3.3f.dll`, `lua51.dll`, `mods\`, and `data\`.
- **Installed mod directory**: `C:\Program Files (x86)\Steam\steamapps\common\The Binding of Isaac Rebirth\mods\live_sprite_swap_demo`
  - Existing mod save-data directory: `C:\Program Files (x86)\Steam\steamapps\common\The Binding of Isaac Rebirth\data\live_sprite_swap_demo`
- **REPENTOGON directory**: `C:\Program Files (x86)\Steam\steamapps\common\The Binding of Isaac Rebirth\Repentogon`
  - Contains `isaac-ng.exe`, `DONT RUN THE EXE DIRECTLY.txt`, `zhlREPENTOGON.dll` (custom `NebiusBridge` markers detected by `inspect`), `libzhl.dll`, `zhlLoader.dll`, `freetype.dll`, `Lua5.3.3r.dll` (Lua 5.4.6), `Lua5.3.3f.dll`, `repentogon.log`, `rgon_changelog.txt` (top entry `v1.1.3`), and setup backups.
  - Does **not** contain `REPENTOGONLauncher.exe`.
- **REPENTOGON launcher executable**: `C:\Users\rbyor\REPENTOGONLauncher\REPENTOGONLauncher.exe`
  - Located in a standalone user directory (alongside `launcher-data`, `launcher-data.bin`, `launcher.log`, `updater.log`, `steam_appid.txt`; cache at `C:\Users\rbyor\AppData\Roaming\REPENTOGONLauncher_Cache`).
  - **Detection gap for Milestone 5:** `scripts/setup/detect.mjs` currently detects `game`, `mod`, `repentogon`, and `log`, but does **not** detect `REPENTOGONLauncher.exe`. Because the launcher is installed outside the Isaac/`Repentogon` directory, Milestone 5 (`bridge/isaac-session.mjs`) must support an explicit configured path plus probing common user install paths (such as `%USERPROFILE%\REPENTOGONLauncher\REPENTOGONLauncher.exe`), and must **never** invoke `Repentogon\isaac-ng.exe` directly.
- **Isaac log file**: `C:\Users\rbyor\Documents\My Games\Binding of Isaac Repentance+\log.txt`
  - Exists (`36,340` bytes; last written `2026-12-17 20:49:11` local time).
  - Selective log evidence from the latest recorded run:
    - Executable: `C:\Program Files (x86)\Steam\steamapps\common\The Binding of Isaac Rebirth\Repentogon\isaac-ng.exe --luaheapsize=1024M`
    - Game version: `Binding of Isaac: Repentance+ v1.9.7.12.J273` (`Game Version: J273`)
    - REPENTOGON version (from `[NebiusBridge] state` log line): `"repentogon_version": "dev build"` (`rgon_changelog.txt` top version: `v1.1.3`)
    - Hook evidence (`Repentogon\repentogon.log`): ZHL initialized and resolved `LuaEngine::LuamodCMD`, confirming the `luamod` command hook is present in the installed build (live execution still needs testing).
    - Loaded production mod: `live_sprite_swap_demo(900001)` -> `[Live Sprite Swap Demo] v1.14.1 loaded`
    - Lua version: not printed in `log.txt`.
- **Setup state directory**: `C:\Users\rbyor\AppData\Local\tboi-agent\f94c3af715d822029ee47317`

## 3. Current Process Status

- Checked via PowerShell `Get-Process` matching `isaac|repentogon`:
  - `isaac-ng.exe`: **Not running**
  - `REPENTOGONLauncher.exe`: **Not running**
  - No other Isaac or REPENTOGON processes active.

## 4. Pending Live Verification Checklist (User Action — Save File 2 or 3 Only)

Do **not** use Save File 1. Complete these checks manually in a disposable **Save File 2 or 3** session to close the live portion of Milestone 0:

1. Launch Isaac using `C:\Users\rbyor\REPENTOGONLauncher\REPENTOGONLauncher.exe` (never `Repentogon\isaac-ng.exe` directly).
2. Select **Save File 2 or Save File 3**, confirm `Live Sprite Swap Demo` (`live_sprite_swap_demo`) is enabled in the Mods menu, and enter a disposable run (or test console at run start).
3. Open the REPENTOGON debug console (`~`) and run:
   - `lua print(_VERSION)`
     - Expected: `Lua 5.4` (consistent with `Repentogon\Lua5.3.3r.dll` and `wasmoon@1.16.0`).
   - `lua print(REPENTOGON and REPENTOGON.Version or "nil")` (optional, to record the exact runtime version string alongside `"dev build"`).
4. Test Lua hot-reload in the debug console:
   - `luamod live_sprite_swap_demo`
   - Verify whether the mod reloads cleanly without crash or Lua error, inspect `log.txt` for the reload messages, and record whether `luamod` is safe mid-run vs only at run start on this build.
5. Record the observed results below before starting Milestone 4 (offline Lua validator pinning) or Milestone 5 (workbench reload flow):
   - Date / save slot used (`2` or `3`): `TBD`
   - Game version & REPENTOGON version: `TBD`
   - Live `_VERSION` output: `TBD`
   - `luamod live_sprite_swap_demo` result & caveats: `TBD`

## 5. Impact Analysis: `demo/live-sprite-swap` -> `demo/tboi-agent` Rename Note

Line 72 of `docs/CUSTOM_ITEM_WORKBENCH_PLAN.md` includes the inline note:
`update the mod to be called demo/tboi-agent`.

**Decision for Milestone 0:** Do **not** rename `demo/live-sprite-swap` or `live_sprite_swap_demo` during Milestone 0.

### Scope & Compatibility Impact

1. **Repository source references (`39` files match `live-sprite-swap`):**
   - Core tooling & scripts: `package.json` (`aisaac:prepare`, `characters:art`), `bridge/sync-mod.mjs`, `bridge/server.mjs`, `bridge/generate.mjs`, `scripts/safe-sync.mjs`, `scripts/build-release.mjs`, `scripts/setup/install.mjs`, `scripts/setup/doctor.mjs`, `scripts/generate-condition-metadata.mjs`, `scripts/generate-effect-metadata.mjs`, `scripts/power-diversity.mjs`, `scripts/conditional-acceptance.mjs`, `native/ipc/prepare-art-slots.mjs`.
   - Tests & docs: 15+ test files across `bridge/`, `native/`, and `scripts/`, plus `docs/` and `.gitignore`.
2. **Installed mod folder & identity references (`9` files match `live_sprite_swap_demo`):**
   - `demo/live-sprite-swap/metadata.xml` declares `<name>Live Sprite Swap Demo</name>`, `<directory>live_sprite_swap_demo</directory>`, `<id>900001</id>`.
   - `demo/live-sprite-swap/main.lua` calls `RegisterMod("Live Sprite Swap Demo", 1)` and persists run/slot/power-ledger data via `Demo:SaveData(...)` / `Demo:LoadData(...)`.
   - `scripts/setup/detect.mjs` defaults `mod` to `<game>/mods/live_sprite_swap_demo`.
   - `scripts/setup/install.mjs` (line 49) enforces a safety guard requiring `metadata.xml` to contain `<directory>live_sprite_swap_demo</directory>` before syncing/overwriting.
3. **Save data & installed artwork risk:**
   - Isaac keys `SaveData`/`LoadData` and installed files by mod identity (`<game>\data\live_sprite_swap_demo` and `<game>\mods\live_sprite_swap_demo`).
   - Renaming the installed mod directory or `RegisterMod` name without a coordinated migration would orphan existing `save*.dat` files, reservation ledgers, predeclared/generated artwork slots, and Isaac's enabled-mod state.

### Recommendation

Treat the rename as a dedicated, self-contained task in its own worktree after an explicit scope choice:
- **Option A (lowest risk):** Rename only the repository source directory (`demo/live-sprite-swap` -> `demo/tboi-agent`) while preserving the installed Isaac mod directory (`live_sprite_swap_demo`), `metadata.xml` `<directory>`/`<id>`, and `RegisterMod(...)` identity so existing saves, ledgers, and art remain unbroken.
- **Option B (full mod identity rename):** Rename both the repository folder and the installed mod folder/metadata, paired with an explicit setup migration plan (or side-by-side compatibility) for `mods/live_sprite_swap_demo`, `data/live_sprite_swap_demo`, `install.mjs` guards, `doctor.mjs`, `build-release.mjs`, and `npm test` + `npm run test:setup`.
