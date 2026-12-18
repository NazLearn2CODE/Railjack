# HANDOFF — sync Three.js prompt upgrade to the office machine (2026-12-18)

For O (office / Orokin). Naz asked for this handoff. Delete this file once done.

## What changed (commit `3b2785c`, on `main`)

The Newsroom infographic Three.js prompt button got four upgrades:
- Per-paragraph read-time tags: `text … [10 secs]`. Two or more tagged paragraphs
  give a camera tour (one station per paragraph, length = sum of tags, no loop).
  One paragraph gives a still camera and a seamless loop.
- 9 lighting rigs, all on top of a three-point floor (key, fill, rim).
- A new "Glass & Caustics" look.
- Jev picks look, lighting and camera. If Jev is unsure or missing, fixed rules pick.

Full record: `B-sessions/2026-12-18-threejs-lighting-jev-camera-tour.md`.

## Steps

1. Pull the code.
   ```
   cd "$HOME/Coding Projects/Railjack" && git pull
   ```
2. Build the dashboard. The build output is not in git, so this step is required.
   ```
   cd frontend && npm install && npm run build && cd ..
   ```
3. Restart the hub.
   ```
   systemctl --user restart railjack
   ```
4. Check it works. Expect `tour 15` printed.
   ```
   curl -s localhost:8700/api/newsroom/infographic/threejs -H 'content-type: application/json' \
     -d '{"text":"X\n[inf]\nA 5 percent rise. [10 secs]\n\nThen 7 percent. [5 secs][inf/]","block":1}' \
     | python3 -c "import json,sys;r=json.load(sys.stdin);print(r['camera_mode'],r['runtime']['seconds'],r['jev'])"
   ```

## Jev on the office machine

- Jev needs `~/.hermes/scripts/jev_meter.py` and
  `~/.hermes/skills/autonomous-ai-agents/askjev/` with a working key.
- If they are missing, nothing breaks. Every pick uses the rules, and each prompt
  says "Jev not used". The check in step 4 then shows `'used': False`.
- To get Jev picks, copy those two paths from home. Ask Naz before you copy any key.

## If something fails

- Tests: `.venv/bin/python -m pytest tests/test_infographic_threejs.py -q`. Expect all green.
- `tests/test_seo_site_audit.py::test_flow_scope_images_no_probes` already failed
  before this change. Ignore it.
- Roll back: `git checkout 2122015 -- app/newsroom/newsroom.py frontend/src/components/NewsroomPanel.tsx`,
  then rebuild and restart.
