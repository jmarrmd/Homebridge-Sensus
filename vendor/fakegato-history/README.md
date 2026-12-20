# fakegato-history (vendored)

A copy of [fakegato-history](https://github.com/simont77/fakegato-history) 0.6.7
(MIT, see LICENSE), which emulates the Eve app's history service.

Changed from upstream: the optional Google Drive storage backend is removed. Upstream
loads the `googleapis` package whenever the module is required, which adds about 70 MB
of memory and crashed Homebridge on a Raspberry Pi Zero 2 W. Only `storage: 'fs'` is
supported here.
