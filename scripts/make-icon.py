#!/usr/bin/env python3
"""Build the THECAST-AI app icon from the THE CAST master artwork."""
from PIL import Image
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
SOURCE = ROOT / "build" / "thecast-icon-source.png"
OUT = ROOT / "build" / "icon.png"

img = Image.open(SOURCE).convert("RGB")
if img.size != (1024, 1024):
    img = img.resize((1024, 1024), Image.LANCZOS)
img.save(OUT)
print("icon written:", OUT, img.size)
