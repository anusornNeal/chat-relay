# Full symbol/dependency graph support (REL-53)

| Language | Declarations | Import/module edges | Semantic references |
|---|---|---|---|
| JS / JSX / MJS / CJS, TS / TSX / MTS / CTS | TypeScript 5.9.3 recovered syntax AST | Relative module path candidates against the same file generation; unique observed path only | Not supported |
| Kotlin / KTS | Anchored lexical declaration candidates; comment/string masking, lexical offsets | Explicit imports as unresolved or same-generation qualified-name candidates | Not supported |
| Other | File-index lexical fallback | Unknown | Not supported |

This is not a compiler/LSP/type-checker, and relative path evidence is not runtime resolution. Dynamic import/require, alias mapping, generated code, DI/reflection, overload binding, inheritance and runtime dispatch remain unknown. Symbol identity includes workspace, path, declaration offset, kind/name (stable for unchanged source); changed source spans are revision-bound. Kotlin cannot claim AST scope; nested declarations are lexical depth candidates. The TypeScript parser runs only inside a bounded transient worker with heap/stack limits, chunk size and timeout; no permanent process, parser network request, native binary or model. A trusted scheduler must own the managed worker admission (REL-60). Exact package closure: pinned TypeScript 5.9.3, no native addons, Node worker_threads. Incremental reuse by file content fingerprint; stale or partial source generation is never silently labeled current. See module tests for exact fixture coverage; actual project resolution, worker pressure and packaging integration remain open.
