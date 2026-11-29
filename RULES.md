# Rules

1. A plugin is one folder in `plugins/`. It is either hosted, or registered with `source` pointing to a public repository that has at least one Release.
2. Ids are first come and unique, and must not impersonate Canvas.
3. Plugins use only published interfaces and released Canvas artifacts: no Canvas source or `@icm/*` imports, no Canvas checkout, and nothing outside their own folder.
4. Issues about a hosted plugin go to this repository. Issues about a registered plugin go to its source repository.
5. A plugin is removed or archived if it is malicious, if it stays broken for more than 60 days and nobody adopts it, or if its maintainers ask.
6. Being listed is not an endorsement by Canvas.
