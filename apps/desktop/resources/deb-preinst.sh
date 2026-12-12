#!/bin/sh
# The old "desktop" package's removal script deletes /usr/bin/staaash and the
# AppArmor profile, which this package now owns. dpkg keeps that script after
# the swap and runs it again on purge, so drop it.
old=/var/lib/dpkg/info/desktop.postrm
if [ -f "$old" ] && grep -q /opt/Staaash/ "$old"; then
  rm -f "$old"
fi
