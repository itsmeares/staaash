#!/bin/sh
# rpm runs the old package's removal script after the new package's install
# script, and that script deletes the command link. This runs after both.
if [ ! -e /usr/bin/staaash ]; then
  if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --install /usr/bin/staaash staaash /opt/Staaash/staaash 100 ||
      ln -sf /opt/Staaash/staaash /usr/bin/staaash
  else
    ln -sf /opt/Staaash/staaash /usr/bin/staaash
  fi
fi
