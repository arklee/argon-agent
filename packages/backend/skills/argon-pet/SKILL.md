---
name: argon-pet
description: Create or replace an Argon desktop pet skin (桌宠、换肤) from a description, reference photos, drawings or GIFs. Generate pet images, animations and importable .argonpet files without writing a plugin.
---

Make the artwork and package, not just instructions. No Argon checkout or SDK is needed.
For new controls, floating windows or custom behavior use argon-extension instead.

1. Use the user's description or attached reference. Preserve distinctive markings, colors and proportions. Default to a transparent square canvas, centered full body, consistent ground line and padding. Use available image generation/editing tools; never upload private photos to another service without consent. If unavailable, use supplied artwork locally or draw an original simple vector/pixel character. Ask for an accessible file if a reference is missing.
2. Start with idle. Reuse the approved look for other poses. For a quick replacement one image is enough. For animation, use a looping GIF, animated WebP or APNG, or a regular grid of frames. Check actual transparency, edges, alignment and loop continuity; don't label stills as animations.
3. In a fresh staging directory put idle.png (required pose; GIF or WebP also works) and optional sleep, working, attention, done, error, drag and poke images named the same way. Missing states reuse idle. Convert JPEG photos to PNG. For simple named files no manifest is needed.
4. For a custom name or grid animation add pet.json at the archive root. Include every desired state explicitly. Example with a horizontal strip of six equal cells, no gutters, read left to right:

~~~json
{"name":"Luna","states":{"idle":"idle.png","working":{"sheet":"work.png","frames":6,"columns":6,"fps":8}}}
~~~

5. ZIP only the staged assets at archive root, not the project or source photos. Keep the archive under 10 MiB, each image under 8 MiB, total unpacked under 32 MiB. Example using Python 3 from the staging directory (choose an unused output name):

~~~python
from pathlib import Path
from zipfile import ZipFile, ZIP_STORED
import json

files = sorted(p for p in Path(".").iterdir() if p.is_file() and not p.is_symlink()
               and (p.name == "pet.json" or p.suffix.lower() in {".png", ".gif", ".webp"}))
names = {p.name for p in files}
if "pet.json" in names:
    states = json.loads(Path("pet.json").read_text(encoding="utf8"))["states"]
    assert "idle" in states
    assert all((v if isinstance(v, str) else v["sheet"]) in names for v in states.values())
else:
    assert any(p.stem == "idle" for p in files)
assert all(p.stat().st_size < 8*1024**2 for p in files)
assert sum(p.stat().st_size + 256 for p in files) < 10*1024**2
with ZipFile("../Luna.argonpet", "x", ZIP_STORED) as z:
    for p in files:
        z.write(p, p.name)
with ZipFile("../Luna.argonpet") as z:
    assert z.testzip() is None
~~~

6. Deliver the package and a preview if possible. Explain in the user's language: Settings → Pet → import the .argonpet file, preview states, select the skin and enable the pet. Import happens on the client; do not edit app storage or claim installation. If backend is remote, ensure the user can transfer the file to the client.
