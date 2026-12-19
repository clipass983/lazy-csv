import type { Span } from './csv.js'

export type RowId = Readonly<Span> | Readonly<{ added: number }>
type Added = { id: RowId; cells: string[]; group: Group | undefined }
type Group = { span: Span; before: Added[]; replacement?: string[] | null }
// Only structural edits participate in this AVL tree. Each subtree stores
// its net change in row count, relative to immutable original row numbers.
type Shift = { group: Group; left?: Shift; right?: Shift; height: number; delta: number }

function height(node?: Shift) { return node?.height ?? 0 }
function update(node: Shift) {
  const { left, right, group } = node
  node.height = 1 + Math.max(height(left), height(right))
  node.delta = (left?.delta ?? 0) + (right?.delta ?? 0)
    + group.before.length - Number(group.replacement === null)
  return node
}

function rotateLeft(node: Shift) {
  const pivot = node.right!
  node.right = pivot.left
  pivot.left = update(node)
  return update(pivot)
}

function rotateRight(node: Shift) {
  const pivot = node.left!
  node.left = pivot.right
  pivot.right = update(node)
  return update(pivot)
}

function adjust(node: Shift | undefined, group: Group): Shift {
  if (!node) return update({ group, height: 1, delta: 0 })
  if (group === node.group) return update(node)
  if (group.span.index < node.group.span.index) node.left = adjust(node.left, group)
  else node.right = adjust(node.right, group)
  const balance = height(node.left) - height(node.right)
  if (balance > 1) {
    const child = node.left!
    if (height(child.left) < height(child.right)) node.left = rotateLeft(child)
    return rotateRight(node)
  }
  if (balance < -1) {
    const child = node.right!
    if (height(child.right) < height(child.left)) node.right = rotateRight(child)
    return rotateLeft(node)
  }
  return update(node)
}

export class Edits {
  private issued = new WeakSet<RowId>()
  private groups = new Map<number, Group>()
  private tail: Added[] = []
  // Keep the entry itself stable across splices. Only structural changes
  // need to locate it in its group (or the tail for appended rows).
  private added = new Map<RowId, Added>()
  private serial = 0
  private shifts?: Shift

  issue(span: Span): RowId {
    this.issued.add(Object.freeze(span))
    return span
  }

  private ordered() {
    return Array.from(this.groups.values()).sort((a,b) => a.span.start - b.span.start)
  }

  resolve(n: number): number | Added {
    let node = this.shifts
    while (node) {
      const { group, left, right } = node
      const offset = (left?.delta ?? 0) + group.span.index
      if (n < offset) {
        node = left
      } else {
        if (n - offset < group.before.length) return group.before[n - offset]
        n -= (left?.delta ?? 0) + group.before.length - Number(group.replacement === null)
        node = right
      }
    }
    return n
  }

  appended(index: number) {
    return this.tail[index]
  }

  replacement(span: Span) {
    return this.groups.get(span.start)?.replacement
  }

  private original(id: Readonly<Span>) {
    if (!this.issued.has(id)) throw Error('Unknown row')
    let g = this.groups.get(id.start)
    if (!g) {
      g = { span: id, before: [] }
      this.groups.set(id.start, g)
    }
    if (g.replacement === null) throw Error('Deleted row')
    return g
  }

  private entry(id: RowId) {
    const entry = this.added.get(id)
    if (!entry) throw Error('Unknown or deleted row')
    return entry
  }

  insert(anchor: RowId | undefined, cells: string[]) {
    const target = anchor && 'added' in anchor ? this.entry(anchor) : undefined
    const group = anchor && !('added' in anchor) ? this.original(anchor) : target?.group
    const list = group?.before ?? this.tail
    const position = target ? list.indexOf(target) : list.length
    const id = Object.freeze({ added: ++this.serial })
    const entry = { id, cells, group }
    if (position === list.length) list.push(entry)
    else list.splice(position, 0, entry)
    this.added.set(id, entry)
    if (group) this.shifts = adjust(this.shifts, group)
    return id
  }

  change(id: RowId, cells: string[] | null) {
    if ('added' in id) {
      const entry = this.entry(id)
      if (cells) {
        entry.cells = cells
        return
      }
      const { group } = entry
      const list = group?.before ?? this.tail
      list.splice(list.indexOf(entry), 1)
      this.added.delete(id)
      if (group) this.shifts = adjust(this.shifts, group)
    } else {
      const group = this.original(id)
      group.replacement = cells
      if (!cells) this.shifts = adjust(this.shifts, group)
    }
  }

  snapshot() {
    return {
      groups: this.ordered().map(g => ({ ...g, before: g.before.map(a => a.cells) })),
      tail: this.tail.map(a => a.cells)
    }
  }
}
