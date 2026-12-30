import type { Span } from './csv.js'

// A private member also keeps object spreads from copying the brand.
declare class IssuedRow {
  private readonly issued: void
}

/**
 * An original row has its zero-based source `index` and byte range
 * `[start, end)`. Inserted and appended rows have an `added` serial number.
 * These values stay fixed when positions change. For edits, pass the
 * issued object back to the same table. Copies and deleted IDs are invalid.
 */
export type RowId = IssuedRow & (Readonly<Span> | Readonly<{ added: number }>)
type Added = { id: RowId; cells: string[]; group: Group | undefined; block: Block }
type Group = { span: Span; before: AddedRows; replacement?: string[] | null }
// IDs point to blocks so splices only shift later block offsets.
type Block = { start: number; rows: Added[] }
const capacity = 256

class AddedRows {
  private blocks: Block[] = []
  length = 0

  at(index: number): Added | undefined {
    if (index < 0 || index >= this.length) return undefined
    let lo = 0, hi = this.blocks.length
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (this.blocks[mid].start <= index) lo = mid
      else hi = mid
    }
    const block = this.blocks[lo]
    return block.rows[index - block.start]
  }

  insert(id: RowId, cells: string[], group?: Group, target?: Added): Added {
    let block = target?.block ?? this.blocks[this.blocks.length - 1]
    if (!block || (!target && block.rows.length === capacity)) {
      block = { start: this.length, rows: [] }
      this.blocks.push(block)
    }
    const entry = { id, cells, group, block }
    if (!target) block.rows.push(entry)
    else {
      block.rows.splice(block.rows.indexOf(target), 0, entry)
      const next = this.blocks.indexOf(block) + 1
      for (let i = next; i < this.blocks.length; i++) this.blocks[i].start++
      if (block.rows.length > capacity) {
        const rows = block.rows.splice(capacity / 2)
        const split = { start: block.start + block.rows.length, rows }
        for (const row of rows) row.block = split
        this.blocks.splice(next, 0, split)
      }
    }
    this.length++
    return entry
  }

  remove(entry: Added) {
    const block = entry.block
    const index = this.blocks.indexOf(block)
    block.rows.splice(block.rows.indexOf(entry), 1)
    this.length--
    for (let i = index + 1; i < this.blocks.length; i++) this.blocks[i].start--
    if (!block.rows.length) return void this.blocks.splice(index, 1)
    // Merge adjacent small blocks to bound fragmentation under churn.
    const left = this.blocks[index - 1]
    const first = left && left.rows.length + block.rows.length <= capacity ? index - 1 : index
    const a = this.blocks[first], b = this.blocks[first + 1]
    if (b && a.rows.length + b.rows.length <= capacity) {
      for (const row of b.rows) {
        row.block = a
        a.rows.push(row)
      }
      this.blocks.splice(first + 1, 1)
    }
  }

  snapshot() {
    if (!this.length) return emptySnapshot
    const result: string[][] = []
    for (const block of this.blocks) for (const row of block.rows) result.push(row.cells)
    return result
  }
}

// Copy on first insertion. Replacement and deletion groups share this list.
const emptyRows = new AddedRows()
const emptySnapshot: readonly string[][] = []

// Only structural edits affect the AVL subtree deltas from original row counts.
type Shift = { group: Group; left?: Shift; right?: Shift; height: number; delta: number }

function height(node?: Shift) { return node?.height ?? 0 }
function update(node: Shift) {
  const { left, right, group } = node
  node.height = 1 + Math.max(height(left), height(right))
  node.delta = (left?.delta ?? 0) + (right?.delta ?? 0)
    + group.before.length - Number(group.replacement === null)
  return node
}

type Side = 'left' | 'right'
function rotate(node: Shift, side: Side, other: Side) {
  const pivot = node[other]!
  node[other] = pivot[side]
  pivot[side] = update(node)
  return update(pivot)
}

function adjust(node: Shift | undefined, group: Group, remove = false): Shift | undefined {
  if (!node) return update({ group, height: 1, delta: 0 })
  if (group === node.group) {
    if (!remove) return update(node)
    if (!node.left || !node.right) return node.left ?? node.right
    // Replace a two-child node with its in-order successor, then rebalance on return.
    let next = node.right
    while (next.left) next = next.left
    node.group = next.group
    node.right = adjust(node.right, next.group, true)
  } else {
    const side = group.span.index < node.group.span.index ? 'left' : 'right'
    node[side] = adjust(node[side], group, remove)
  }
  const balance = height(node.left) - height(node.right)
  if (Math.abs(balance) > 1) {
    const side = balance > 0 ? 'left' : 'right'
    const other = balance > 0 ? 'right' : 'left'
    const child = node[side]!
    if (height(child[side]) < height(child[other])) node[side] = rotate(child, side, other)
    return rotate(node, other, side)
  }
  return update(node)
}

export class Edits {
  private issued = new WeakSet<RowId>()
  private groups = new Map<number, Group>()
  private tail = new AddedRows()
  private added = new Map<RowId, Added>()
  private serial = 0
  private shifts?: Shift

  issue(span: Span): RowId {
    const id = Object.freeze(span) as RowId
    this.issued.add(id)
    return id
  }

  // Keep n visible. Undoing deletions mid-search can exceed Number.MAX_SAFE_INTEGER.
  shiftAt(n: number): number | Added {
    let shift = 0
    let node = this.shifts
    while (node) {
      const { group, left, right } = node
      const preceding = shift + (left?.delta ?? 0)
      const offset = group.span.index + preceding
      if (n < offset) {
        node = left
      } else {
        if (n - offset < group.before.length) return group.before.at(n - offset)!
        shift = preceding + group.before.length - Number(group.replacement === null)
        node = right
      }
    }
    return shift
  }

  appended(index: number) {
    return this.tail.at(index)
  }

  replacement(span: Span) {
    return this.groups.get(span.start)?.replacement
  }

  private original(id: IssuedRow & Readonly<Span>) {
    if (!this.issued.has(id)) throw Error('Unknown row')
    let g = this.groups.get(id.start)
    if (!g) {
      g = { span: id, before: emptyRows }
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
    const added = anchor && 'added' in anchor
    const target = added ? this.entry(anchor) : undefined
    const group = anchor && !added ? this.original(anchor) : target?.group
    if (group?.before === emptyRows) group.before = new AddedRows()
    const list = group?.before ?? this.tail
    const id = Object.freeze({ added: ++this.serial }) as RowId
    this.added.set(id, list.insert(id, cells, group, target))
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
      list.remove(entry)
      this.added.delete(id)
      if (group) {
        const remove = !list.length && group.replacement === undefined
        if (remove) this.groups.delete(group.span.start)
        this.shifts = adjust(this.shifts, group, remove)
      }
    } else {
      const group = this.original(id)
      group.replacement = cells
      if (!cells) this.shifts = adjust(this.shifts, group)
    }
  }

  snapshot() {
    return {
      groups: Array.from(this.groups.values()).sort((a,b) => a.span.start - b.span.start)
        .map(g => ({
          span: g.span,
          replacement: g.replacement,
          before: g.before.snapshot()
        })),
      tail: this.tail.snapshot()
    }
  }
}
