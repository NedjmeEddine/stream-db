# Stream-DB

A local-first, read-only SQLite runtime for the browser that streams content-addressed database slices over HTTP byte ranges with layered memory and local-storage caching.

## Language

**Database**:
A logical, named read-only SQLite dataset addressable by a unique identifier.
_Avoid_: archive, catalog entry, instance

**Build**:
A specific immutable, content-addressed packaging of a **Database**. Publishing updated data for a **Database** creates a new **Build**.
_Avoid_: version, snapshot, release

**Archive**:
The single framed byte stream of a **Database** and its table of contents produced during a **Build** before slicing.
_Avoid_: bundle, image, raw file

**Pack**:
One immutable slice file of an **Archive**, fetched in byte ranges.
_Avoid_: chunk, shard, segment

**Page**:
One SQLite B-tree storage unit inside a **Database**.
_Avoid_: block, sector

**Block**:
One fixed-size transfer and cache unit of an **Archive**, spanning one or more **Pages**.
_Avoid_: page, chunk

**Frame**:
One in-memory cache slot holding a resident **Block**.
_Avoid_: slot, buffer, cache line

**Manifest**:
The metadata and prefetch table for a **Build** that describes its **Blocks**, **Packs**, and predicted access order.
_Avoid_: index, header, config

**Catalog**:
An optional list of available **Databases** and where to fetch each **Database**'s **Manifest**.
_Avoid_: registry, directory, manifest list

**Build Rotation**:
The event where a server publishes a new **Build** for a **Database** while a client is still reading an older **Build**.
_Avoid_: reload, cache invalidation, version mismatch

**Stream-Only Mode**:
A fallback operating mode where a **Database** streams **Blocks** into **Frames** over HTTP without local disk caching because another tab holds the exclusive local cache lock.
_Avoid_: ephemeral mode, memory-only mode, offline mode
