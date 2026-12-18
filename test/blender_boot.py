# SPDX-License-Identifier: GPL-3.0-or-later
# Usado pelo teste e2e: carrega a extensão Claude Bridge sem instalá-la e roda o laço sem interface.
# blender -b --factory-startup --python test/blender_boot.py  (porta em BLENDER_BRIDGE_PORT)
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "blender", "extension"))
import claude_bridge  # noqa: E402

claude_bridge.register()
claude_bridge.run_background()
