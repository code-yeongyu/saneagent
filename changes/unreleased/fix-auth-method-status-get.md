---
type: fix
scope: auth
---
Check isSignedOutRegistration directly on the credential returned by authStorage.get() in authMethodStatus instead of calling authStorage.has(), avoiding a duplicate lookup and preserving compatibility with minimal authStorage test doubles.
