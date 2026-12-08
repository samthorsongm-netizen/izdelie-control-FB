import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Repo } from '../data/repo'
import { restoreSnapshot } from '../data/restore'
import type { Item, Kind, Occurrence, Profile, Snapshot, StageId } from '../model/types'
import { KIND_LABEL } from '../model/types'
import { STAGES, STAGE_BY_ID, hasStage, isOverdue, progressOf, statusOf } from '../model/stages'
import {
  ancestorsOf,
  buildTree,
  canMoveInto,
  pathTitles,
  relatedOf,
  siblingCopies,
  subtree,
  subtreeIds,
  visibleRows,
  walk,
  type Node,
} from '../model/tree'
import { TreeTable } from './TreeTable'
import { LinkedTable, type LinkedRow } from './LinkedTable'
import { AddDialog, EditItemDialog, type AddPayload } from './ItemDialog'
import { MoveDialog } from './MoveDialog'
import { HistoryDialog, UsageDialog } from './InfoDialogs'
import { QtyTable } from './QtyTable'
import { LinkDialog } from './LinkDialog'
import { Confirm } from './Modal'
import { exportXlsx } from './exportXlsx'

type StatusFilter = 'all' | 'done' | 'wip' | 'new'
type Need = 'done' | 'todo'

interface Filters {
  q: string
  kind: Kind | 'all'
  status: StatusFilter
  /** '' все, 'me' — мои, иначе имя ответственного */
  who: string
  overdue: boolean
  stage1: StageId | 'all'
  need1: Need
  stage2: StageId | 'all'
  need2: Need
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e))
const family = (k: Kind) => (k === 'assembly' || k === 'assembly_bch' ? 'asm' : k === 'purchased' ? 'buy' : 'part')
const isAsm = (k: Kind) => k === 'assembly' || k === 'assembly_bch'

const EMPTY_FILTERS: Filters = {
  q: '',
  kind: 'all',
  status: 'all',
  who: '',
  overdue: false,
  stage1: 'all',
  need1: 'todo',
  stage2: 'all',
  need2: 'todo',
}

/** Копии поддерева srcParentId переносим под dstParentId — структурой делимся между копиями. */
function cloneChildren(occs: Occurrence[], srcParentId: string, dstParentId: string): Occurrence[] {
  const out: Occurrence[] = []
  const rec = (src: string, dst: string) => {
    let sort = 1
    for (const o of occs.filter((x) => x.parent_id === src).sort((a, b) => a.sort - b.sort)) {
      const copy: Occurrence = { ...o, id: crypto.randomUUID(), parent_id: dst, sort: sort++ }
      out.push(copy)
      rec(o.id, copy.id)
    }
  }
  rec(srcParentId, dstParentId)
  return out
}

/**
 * Один номер ТС = один состав. У всех вхождений сборки должен быть одинаковый набор
 * компонентов: берём состав первой копии, добавляем уникальное из остальных,
 * затем раскладываем эталон во все копии.
 */
function unifyComposition(occs: Occurrence[], itemId: string): Occurrence[] {
  const parents = occs.filter((o) => o.item_id === itemId && o.parent_id !== null)
  if (parents.length < 2) return occs
  const primary = parents[0]

  const seen = new Set(occs.filter((o) => o.parent_id === primary.id).map((o) => o.item_id))
  const grown: Occurrence[] = []
  for (const p of parents.slice(1)) {
    for (const k of occs.filter((o) => o.parent_id === p.id)) {
      if (seen.has(k.item_id)) continue
      seen.add(k.item_id)
      const root: Occurrence = { ...k, id: crypto.randomUUID(), parent_id: primary.id, sort: 900 + grown.length }
      grown.push(root, ...cloneChildren(occs, k.id, root.id))
    }
  }
  let base = [...occs, ...grown]

  for (const p of parents.slice(1)) {
    const drop = new Set<string>()
    for (const o of base.filter((o) => o.parent_id === p.id)) {
      drop.add(o.id)
      for (const d of subtreeIds(base, o.id)) drop.add(d)
    }
    base = base.filter((o) => !drop.has(o.id))
    base = [...base, ...cloneChildren(base, primary.id, p.id)]
  }
  return base
}

export function ProductPage({
  repo,
  me,
  productId,
  onBack,
}: {
  repo: Repo
  me: Profile
  productId: string
  onBack: () => void
}) {
  const [snap, setSnap] = useState<Snapshot | null>(null)
  const [error, setError] = useState('')
  const [toast, setToast] = useState<{ text: string; bad?: boolean } | null>(null)
  const [f, setF] = useState<Filters>(EMPTY_FILTERS)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [selected, setSelected] = useState<string | null>(null)
  const [flash, setFlash] = useState<string | null>(null)
  const [adding, setAdding] = useState<{ parent: string | null } | null>(null)
  const [editing, setEditing] = useState<Item | null>(null)
  const [moving, setMoving] = useState<Node | null>(null)
  const [deleting, setDeleting] = useState<Node | null>(null)
  const [usage, setUsage] = useState<Item | null>(null)
  const [history, setHistory] = useState(false)
  const [busy, setBusy] = useState(false)
  const [undoInfo, setUndoInfo] = useState<{ label: string; n: number }>({ label: '', n: 0 })
  const [people, setPeople] = useState<string[]>([])
  const [merging, setMerging] = useState<{ draft: Item; target: Item; old: string } | null>(null)
  const [linking, setLinking] = useState<Occurrence | null>(null)
  const [view, setView] = useState<'tree' | 'qty'>('tree')
  const undoRef = useRef<{ label: string; before: Snapshot }[]>([])
  const hasData = useRef(false)

  const canEdit = me.role !== 'viewer'
  const canStructure = me.role === 'admin'

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 3200)
    return () => clearTimeout(t)
  }, [toast])

  const reload = useCallback(async () => {
    try {
      const s = await repo.loadProduct(productId)
      hasData.current = true
      setSnap(s)
      setError('')
    } catch (e) {
      if (!hasData.current) setError(msg(e))
      throw e
    }
  }, [repo, productId])

  useEffect(() => {
    reload().catch(() => {})
  }, [reload])

  useEffect(() => {
    repo
      .listPeople()
      .then(setPeople)
      .catch(() => setPeople([]))
  }, [repo])

  useEffect(() => {
    const off = repo.subscribe(productId, () => reload())
    return () => off()
  }, [repo, productId, reload])

  const tree = useMemo(() => (snap ? buildTree(snap.items, snap.occurrences) : null), [snap])
  const related = useMemo(() => (tree && selected ? relatedOf(tree, selected) : new Set<string>()), [tree, selected])

  /**
   * Компоненты, у которых есть ссылка «относится к» на найденную позицию.
   * Фильтры на них не действуют: смысл — увидеть всё, что привязано к искомому.
   */
  const linkedRows: LinkedRow[] = useMemo(() => {
    const q = f.q.trim().toLowerCase()
    if (!tree || !snap || !q) return []
    const targets = snap.items.filter(
      (i) => i.name.toLowerCase().includes(q) || (i.designation ?? '').toLowerCase().includes(q),
    )
    if (!targets.length) return []
    const ids = new Set(targets.map((t) => t.id))

    const seen = new Map<string, LinkedRow>()
    for (const occ of snap.occurrences) {
      const targetId = occ.link_item_id
      if (!targetId || !ids.has(targetId)) continue
      const node = tree.byOcc.get(occ.id)
      if (!node) continue
      const key = `${occ.item_id}|${targetId}`
      const prev = seen.get(key)
      if (prev) {
        prev.qty += occ.qty
        continue
      }
      const parent = node.occ.parent_id ? tree.byOcc.get(node.occ.parent_id) : null
      seen.set(key, {
        id: key,
        item: node.item,
        target: tree.byItemId.get(targetId),
        qty: occ.qty,
        place: parent ? pathTitles(tree, parent.occ).join(' → ') : 'корень изделия',
      })
    }
    return [...seen.values()].sort((a, b) => a.item.name.localeCompare(b.item.name, 'ru'))
  }, [tree, snap, f.q])

  const pushUndo = (label: string, before: Snapshot) => {
    undoRef.current.push({ label, before })
    if (undoRef.current.length > 10) undoRef.current.shift()
    setUndoInfo({ label, n: undoRef.current.length })
  }

  const commit = async (label: string, optimistic: (s: Snapshot) => Snapshot, persist: () => Promise<void>) => {
    if (!snap) return
    const before = snap
    setSnap(optimistic(before))
    try {
      await persist()
      pushUndo(label, before)
      void repo.log({ product_id: productId, actor: me.name, kind: 'edit', detail: label })
    } catch (e) {
      setSnap(before)
      setToast({ text: msg(e), bad: true })
    }
  }

  const syncOccs = async (before: Occurrence[], after: Occurrence[]) => {
    const afterById = new Map(after.map((o) => [o.id, o]))
    const beforeById = new Map(before.map((o) => [o.id, o]))
    for (const o of before) if (!afterById.has(o.id)) await repo.deleteOcc(o.id)
    for (const o of after) {
      const b = beforeById.get(o.id)
      if (!b) await repo.insertOcc(o)
      else if (b.parent_id !== o.parent_id || b.item_id !== o.item_id || b.sort !== o.sort || b.qty !== o.qty)
        await repo.updateOcc(o)
    }
  }

  const onToggleStage = (node: Node, stage: StageId) => {
    if (!canEdit) return
    const item = node.item
    const next: Item = { ...item, stages: { ...item.stages, [stage]: !item.stages[stage] } }
    void commit(
      `«${STAGE_BY_ID[stage].label}» ${next.stages[stage] ? 'поставлена' : 'снята'} — ${item.name}`,
      (s) => ({ ...s, items: s.items.map((i) => (i.id === item.id ? next : i)) }),
      () => repo.updateItem(next),
    )
  }

  const onField = (item: Item, patch: Partial<Item>, label: string) => {
    if (!canEdit) return
    const next: Item = { ...item, ...patch }
    void commit(
      label,
      (s) => ({ ...s, items: s.items.map((i) => (i.id === item.id ? next : i)) }),
      () => repo.updateItem(next),
    )
  }

  /** Количество — часть состава: у копий сборки оно должно быть одинаковым. */
  const onQty = (occ: Occurrence, qty: number) => {
    if (!canStructure || !snap) return
    const parentItemId = occ.parent_id ? snap.occurrences.find((o) => o.id === occ.parent_id)?.item_id : null
    const copies = parentItemId
      ? siblingCopies(snap.occurrences, parentItemId, occ.item_id).filter((id) => id !== occ.id)
      : []

    const changed = new Map<string, Occurrence>([[occ.id, { ...occ, qty }]])
    for (const id of copies) {
      const o = snap.occurrences.find((x) => x.id === id)
      if (o) changed.set(id, { ...o, qty })
    }

    void commit(
      `Количество: ${tree?.byOcc.get(occ.id)?.item.name ?? ''} — ${qty}`,
      (s) => ({ ...s, occurrences: s.occurrences.map((o) => changed.get(o.id) ?? o) }),
      async () => {
        for (const o of changed.values()) await repo.updateOcc(o)
      },
    )
  }

  const onReorder = (srcId: string, targetId: string, pos: 'before' | 'after') => {
    if (!snap || !tree || !canStructure) return
    const src = tree.byOcc.get(srcId)
    const tgt = tree.byOcc.get(targetId)
    if (!src || !tgt || src.occ.id === tgt.occ.id || tgt.depth === 0) return
    const newParent = tgt.occ.parent_id
    if (!canMoveInto(tree, srcId, newParent)) {
      setToast({ text: 'Нельзя переместить сборку внутрь самой себя', bad: true })
      return
    }
    const oldParent = src.occ.parent_id
    const moved: Occurrence = { ...src.occ, parent_id: newParent }

    const siblings = snap.occurrences.filter((o) => o.parent_id === newParent && o.id !== srcId).sort((a, b) => a.sort - b.sort)
    const at = Math.max(0, siblings.findIndex((o) => o.id === targetId))
    const insertAt = pos === 'before' ? at : at + 1
    const ordered = [...siblings.slice(0, insertAt), moved, ...siblings.slice(insertAt)]

    const changed = new Map<string, Occurrence>()
    ordered.forEach((o, i) => changed.set(o.id, { ...o, sort: i + 1 }))

    if (oldParent !== newParent) {
      snap.occurrences
        .filter((o) => o.parent_id === oldParent && o.id !== srcId)
        .sort((a, b) => a.sort - b.sort)
        .forEach((o, i) => changed.set(o.id, { ...o, sort: i + 1 }))
    } else {
      const parentItemId = tgt.item.id
      const order = ordered.map((o) => o.item_id)
      for (const cp of snap.occurrences.filter((o) => o.item_id === parentItemId && o.id !== newParent)) {
        const kids = snap.occurrences.filter((o) => o.parent_id === cp.id)
        const seq: Occurrence[] = []
        for (const iid of order) {
          const k = kids.find((x) => x.item_id === iid)
          if (k) seq.push(k)
        }
        for (const k of kids) if (!order.includes(k.item_id)) seq.push(k)
        seq.forEach((k, i) => changed.set(k.id, { ...k, sort: i + 1 }))
      }
    }

    void commit(
      `Порядок: ${src.item.name}`,
      (s) => ({ ...s, occurrences: s.occurrences.map((o) => changed.get(o.id) ?? o) }),
      async () => {
        for (const o of changed.values()) await repo.updateOcc(o)
      },
    )
  }

  const setLink = (occ: Occurrence, itemId: string | null) => {
    setLinking(null)
    if (!snap) return
    const next: Occurrence = { ...occ, link_item_id: itemId }
    const from = tree?.byItemId.get(occ.item_id)?.name ?? ''
    const to = itemId ? tree?.byItemId.get(itemId)?.name ?? '' : ''
    void commit(
      itemId ? `Связь: ${from} → ${to}` : `Связь убрана: ${from}`,
      (s) => ({ ...s, occurrences: s.occurrences.map((o) => (o.id === occ.id ? next : o)) }),
      () => repo.updateOcc(next),
    )
  }

  const goToItem = (itemId: string) => {
    if (!tree) return
    const occ = tree.usesOf.get(itemId)?.[0]
    if (!occ) return
    setCollapsed((c) => {
      const n = new Set(c)
      for (const a of ancestorsOf(tree, occ.id)) n.delete(a)
      return n
    })
    setView('tree')
    setF(EMPTY_FILTERS)
    setSelected(occ.id)
    setTimeout(() => {
      document.querySelector(`[data-occ="${occ.id}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      setFlash(occ.id)
      setTimeout(() => setFlash(null), 2200)
    }, 80)
  }

  const onSaveItem = async (next: Item) => {
    setEditing(null)
    const d = next.designation?.trim()
    if (d) {
      const other = await repo.findItemByDesignation(productId, d).catch(() => null)
      if (other && other.id !== next.id) {
        if (!canStructure) {
          setToast({ text: `Номер ${d} уже занят другой позицией`, bad: true })
          return
        }
        setMerging({ draft: next, target: other, old: snap?.items.find((i) => i.id === next.id)?.designation ?? '' })
        return
      }
    }
    onField(next, {}, `Свойства — ${next.name}`)
  }

  const doSwap = async (draft: Item, target: Item, old: string) => {
    setMerging(null)
    if (!snap || !old.trim()) return
    const next = draft.designation ?? ''
    if (family(draft.kind) !== family(target.kind)) {
      setToast({ text: 'У детали и сборки номера не меняем — это разные позиции', bad: true })
      return
    }
    await commit(
      `Обмен номерами: ${old} ↔ ${next}`,
      (s) => ({
        ...s,
        items: s.items.map((i) =>
          i.id === draft.id ? { ...i, designation: next } : i.id === target.id ? { ...i, designation: old } : i,
        ),
      }),
      () => repo.swapDesignations(draft.id, target.id),
    )
  }

  const doMerge = async (draft: Item, target: Item) => {
    setMerging(null)
    if (!snap) return
    if (family(draft.kind) !== family(target.kind)) {
      setToast({ text: 'Сборку с деталью объединить нельзя — сначала приведите типы к одной группе', bad: true })
      return
    }
    const stages: Item['stages'] = { ...draft.stages }
    for (const [k, v] of Object.entries(target.stages)) if (v) stages[k as StageId] = true
    const merged: Item = {
      ...target,
      name: target.name || draft.name,
      kind: draft.kind,
      bch_ref: target.bch_ref || draft.bch_ref,
      supplier: target.supplier || draft.supplier,
      manufacturer_part_no: target.manufacturer_part_no || draft.manufacturer_part_no,
      comment: [target.comment, draft.comment].filter(Boolean).join('\n') || null,
      responsible_3d: target.responsible_3d || draft.responsible_3d,
      due_3d: target.due_3d || draft.due_3d,
      responsible_dwg: target.responsible_dwg || draft.responsible_dwg,
      due_dwg: target.due_dwg || draft.due_dwg,
      stages,
    }

    const before = snap.occurrences
    let next: Occurrence[] = before.map((o) =>
      o.item_id === draft.id
        ? { ...o, item_id: target.id }
        : o.link_item_id === draft.id
          ? { ...o, link_item_id: target.id }
          : o,
    )
    if (isAsm(merged.kind)) next = unifyComposition(next, target.id)

    await commit(
      `Объединено: ${merged.name}`,
      (s) => ({
        ...s,
        items: s.items.filter((i) => i.id !== draft.id).map((i) => (i.id === target.id ? merged : i)),
        occurrences: next,
      }),
      async () => {
        await repo.updateItem(merged)
        await syncOccs(before, next)
        await repo.deleteItem(draft.id)
      },
    )
  }

  const onAdd = async (payload: AddPayload) => {
    if (!snap) return
    const parentId = adding?.parent ?? null
    setAdding(null)
    const item: Item | undefined = payload.draft
      ? {
          id: crypto.randomUUID(),
          product_id: productId,
          designation: payload.draft.designation,
          name: payload.draft.name,
          kind: payload.draft.kind,
          bch_ref: payload.draft.bch_ref,
          supplier: null,
          manufacturer_part_no: null,
          comment: null,
          responsible_3d: null,
          due_3d: null,
          responsible_dwg: null,
          due_dwg: null,
          stages: {},
        }
      : undefined
    const itemId = item?.id ?? payload.itemId
    if (!itemId) return
    const siblings = snap.occurrences.filter((o) => o.parent_id === parentId)
    const sort = siblings.reduce((m, o) => Math.max(m, o.sort), 0) + 1
    const occ: Occurrence = {
      id: crypto.randomUUID(),
      product_id: productId,
      parent_id: parentId,
      item_id: itemId,
      qty: payload.qty,
      sort,
      link_item_id: null,
    }

    const parentItemId = parentId ? snap.occurrences.find((o) => o.id === parentId)?.item_id : null
    const copies = parentItemId
      ? snap.occurrences.filter((o) => o.item_id === parentItemId && o.id !== parentId)
      : []
    const extra: Occurrence[] = copies.map((c) => ({
      ...occ,
      id: crypto.randomUUID(),
      parent_id: c.id,
      sort: snap.occurrences.filter((o) => o.parent_id === c.id).reduce((m, o) => Math.max(m, o.sort), 0) + 1,
    }))

    const name = item?.name ?? snap.items.find((i) => i.id === itemId)?.name ?? ''
    await commit(
      `Добавлено: ${name}`,
      (s) => ({
        ...s,
        items: item ? [...s.items, item] : s.items,
        occurrences: [...s.occurrences, occ, ...extra],
      }),
      async () => {
        if (item) await repo.insertItem(item)
        await repo.insertOcc(occ)
        for (const o of extra) await repo.insertOcc(o)
      },
    )
    if (parentId) {
      setCollapsed((c) => {
        const n = new Set(c)
        n.delete(parentId)
        return n
      })
    }
  }

  const onMoveNode = async (node: Node, parentId: string | null) => {
    if (!snap || !tree) return
    if (!canMoveInto(tree, node.occ.id, parentId)) {
      setToast({ text: 'Нельзя переместить сборку внутрь самой себя', bad: true })
      return
    }
    const siblings = snap.occurrences.filter((o) => o.parent_id === parentId && o.id !== node.occ.id)
    const sort = siblings.reduce((m, o) => Math.max(m, o.sort), 0) + 1
    const next: Occurrence = { ...node.occ, parent_id: parentId, sort }
    setCollapsed((c) => {
      const n = new Set(c)
      if (parentId) n.delete(parentId)
      return n
    })
    await commit(
      `Перемещено: ${node.item.name}`,
      (s) => ({ ...s, occurrences: s.occurrences.map((o) => (o.id === next.id ? next : o)) }),
      () => repo.updateOcc(next),
    )
  }

  const onDelete = (mode: 'all' | 'promote') => {
    const node = deleting
    if (!node || !snap) return
    setDeleting(null)
    const nodes = subtree(node)
    const occIds = new Set(nodes.map((n) => n.occ.id))

    if (mode === 'promote') {
      const parentId = node.occ.parent_id
      const rest = snap.occurrences.filter((o) => !occIds.has(o.id))
      const movedChildren = snap.occurrences.filter((o) => o.parent_id === node.occ.id)
      let sort = rest.filter((o) => o.parent_id === parentId).reduce((m, o) => Math.max(m, o.sort), 0)
      const patched = movedChildren.map((o) => ({ ...o, parent_id: parentId, sort: ++sort }))
      const patchedMap = new Map(patched.map((o) => [o.id, o]))
      void commit(
        `Удалено из сборки (детали подняты): ${node.item.name}`,
        (s) => ({ ...s, occurrences: s.occurrences.filter((o) => !occIds.has(o.id)).map((o) => patchedMap.get(o.id) ?? o) }),
        async () => {
          for (const o of patched) await repo.updateOcc(o)
          await repo.deleteOcc(node.occ.id)
        },
      )
      return
    }

    for (const nd of nodes) {
      const pid = nd.occ.parent_id
      if (!pid || occIds.has(pid)) continue
      const parentItemId = tree?.byOcc.get(pid)?.item.id
      if (!parentItemId) continue
      for (const id of siblingCopies(snap.occurrences, parentItemId, nd.item.id)) {
        if (occIds.has(id)) continue
        occIds.add(id)
        for (const d of subtreeIds(snap.occurrences, id)) occIds.add(d)
      }
    }

    const removed = snap.occurrences.filter((o) => occIds.has(o.id))
    const itemIds = new Set(removed.map((o) => o.item_id))
    const remaining = snap.occurrences.filter((o) => !occIds.has(o.id))
    const usedAfter = new Set(remaining.map((o) => o.item_id))
    const itemsToDelete = [...itemIds].filter((id) => !usedAfter.has(id))

    void commit(
      `Удалено: ${node.item.name} (${removed.length} поз.)`,
      (s) => ({
        ...s,
        occurrences: s.occurrences.filter((o) => !occIds.has(o.id)),
        items: s.items.filter((i) => !itemsToDelete.includes(i.id)),
      }),
      async () => {
        for (const o of removed) await repo.deleteOcc(o.id)
        for (const id of itemsToDelete) await repo.deleteItem(id)
      },
    )
  }

  const undo = async () => {
    const step = undoRef.current.pop()
    if (!step || !snap) return
    setBusy(true)
    try {
      await restoreSnapshot(repo, step.before, snap)
      await reload()
      setToast({ text: `Отменено: ${step.label}` })
    } catch (e) {
      setToast({ text: msg(e), bad: true })
      await reload().catch(() => {})
    } finally {
      setBusy(false)
      setUndoInfo({ label: undoRef.current[undoRef.current.length - 1]?.label ?? '', n: undoRef.current.length })
    }
  }

  const kpi = useMemo(() => {
    if (!tree) return null
    const seen = new Map<string, Item>()
    walk(tree.roots, (n) => seen.set(n.item.id, n.item))
    const all = [...seen.values()]
    const by = (s: string) => all.filter((i) => statusOf(i) === s).length
    const avg = all.length ? all.reduce((a, i) => a + progressOf(i), 0) / all.length : 0
    const d3 = all.filter((i) => hasStage(i.kind, 'st_3d'))
    const dw = all.filter((i) => hasStage(i.kind, 'st_dwg'))
    return {
      total: all.length,
      done: by('done'),
      wip: by('wip'),
      fresh: by('new'),
      overdue: all.filter((i) => isOverdue(i)).length,
      avg,
      d3: { done: d3.filter((i) => i.stages.st_3d).length, total: d3.length },
      dw: { done: dw.filter((i) => i.stages.st_dwg).length, total: dw.length },
    }
  }, [tree])

  const surname = (me.name.split(' ')[0] ?? '').toLowerCase()
  const matches = useCallback(
    (item: Item) => {
      const q = f.q.trim().toLowerCase()
      if (q && !item.name.toLowerCase().includes(q) && !(item.designation ?? '').toLowerCase().includes(q)) return false
      if (f.kind !== 'all' && item.kind !== f.kind) return false
      if (f.status !== 'all' && statusOf(item) !== f.status) return false
      if (f.who) {
        const r = `${item.responsible_3d ?? ''} ${item.responsible_dwg ?? ''}`.toLowerCase()
        if (f.who === 'me') {
          if (!surname || !r.includes(surname)) return false
        } else if (!r.includes(f.who.toLowerCase())) return false
      }
      if (f.overdue && !isOverdue(item)) return false
      const stageHit = (id: StageId | 'all', need: Need) => {
        if (id === 'all') return true
        if (!hasStage(item.kind, id)) return false
        return need === 'done' ? !!item.stages[id] : !item.stages[id]
      }
      if (!stageHit(f.stage1, f.need1)) return false
      if (!stageHit(f.stage2, f.need2)) return false
      return true
    },
    [f, surname],
  )

  const activeFilter = !!(
    f.q ||
    f.kind !== 'all' ||
    f.status !== 'all' ||
    f.who ||
    f.overdue ||
    f.stage1 !== 'all' ||
    f.stage2 !== 'all'
  )

  const rows: Node[] = useMemo(() => {
    if (!tree) return []
    if (!activeFilter) return visibleRows(tree.roots, collapsed)
    const keep = new Set<string>()
    walk(tree.roots, (n) => {
      if (!matches(n.item)) return
      keep.add(n.occ.id)
      for (const a of ancestorsOf(tree, n.occ.id)) keep.add(a)
    })
    const out: Node[] = []
    const rec = (list: Node[]) => {
      for (const n of list) {
        if (!keep.has(n.occ.id)) continue
        out.push(n)
        rec(n.children)
      }
    }
    rec(tree.roots)
    return out
  }, [tree, collapsed, activeFilter, matches])

  const stageOptions = (
    <>
      <option value="all">этап не важен</option>
      {STAGES.map((s) => (
        <option key={s.id} value={s.id}>
          {s.label}
        </option>
      ))}
    </>
  )

  const parentName = adding ? (adding.parent ? tree?.byOcc.get(adding.parent)?.item.name ?? '—' : 'Корень изделия') : ''
  if (!snap) return <div className="empty-state">{error || 'Загрузка…'}</div>

  return (
    <>
      <div className="product-head">
        <button className="btn ghost sm" onClick={onBack}>
          ← Изделия
        </button>
        <div>
          <h2>{snap.product.name}</h2>
          <div className="code">{snap.product.code || 'без номера'}</div>
        </div>
        <div className="grow" />
        <div className="row">
          <button className="btn" onClick={undo} disabled={!undoInfo.n || busy} title={undoInfo.n ? `Отменить: ${undoInfo.label}` : 'Нечего отменять'}>
            ↶ Отменить{undoInfo.n ? ` (${undoInfo.n})` : ''}
          </button>
          <button className="btn" onClick={() => setHistory(true)}>
            История
          </button>
          <button className="btn" onClick={() => void exportXlsx(snap)}>
            Excel
          </button>
          <button className="btn" onClick={() => window.print()}>
            Печать
          </button>
          {canStructure && (
            <button className="btn primary" onClick={() => setAdding({ parent: tree?.roots[0]?.occ.id ?? null })}>
              + Позиция
            </button>
          )}
        </div>
      </div>

      {error && <div className="banner">{error}</div>}

      {kpi && (
        <div className="kpis">
          <div className="kpi">
            <div className="k">Позиций</div>
            <div className="v">{kpi.total}</div>
          </div>
          <div className="kpi ok">
            <div className="k">Готово</div>
            <div className="v">{kpi.done}</div>
          </div>
          <div className="kpi">
            <div className="k">В работе</div>
            <div className="v">{kpi.wip}</div>
          </div>
          <div className="kpi">
            <div className="k">Не начато</div>
            <div className="v">{kpi.fresh}</div>
          </div>
          <div className={`kpi${kpi.overdue ? ' bad' : ''}`}>
            <div className="k">Просрочено</div>
            <div className="v">{kpi.overdue}</div>
          </div>
          <div className="kpi">
            <div className="k">Средняя готовность</div>
            <div className="v">{Math.round(kpi.avg * 100)}%</div>
          </div>
          <div className="kpi">
            <div className="k">3D</div>
            <div className="v">
              {kpi.d3.done} <small>из {kpi.d3.total}</small>
            </div>
          </div>
          <div className="kpi">
            <div className="k">Чертежи</div>
            <div className="v">
              {kpi.dw.done} <small>из {kpi.dw.total}</small>
            </div>
          </div>
        </div>
      )}

      <div className="toolbar">
        <button className={`chip-toggle${view === 'tree' ? ' on' : ''}`} onClick={() => setView('tree')}>
          Структура
        </button>
        <button className={`chip-toggle${view === 'qty' ? ' on' : ''}`} onClick={() => setView('qty')}>
          Количество по изделию
        </button>
      </div>

      {view === 'qty' ? (
        tree && <QtyTable tree={tree} onUsage={setUsage} />
      ) : (
        <>
          <div className="toolbar">
            <input
              type="search"
              placeholder="Поиск по номеру ТС или наименованию…"
              value={f.q}
              onChange={(e) => setF({ ...f, q: e.target.value })}
            />
            <select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as Kind | 'all' })}>
              <option value="all">Все типы</option>
              {(Object.keys(KIND_LABEL) as Kind[]).map((k) => (
                <option key={k} value={k}>
                  {KIND_LABEL[k]}
                </option>
              ))}
            </select>
            <select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as StatusFilter })}>
              <option value="all">Любой статус</option>
              <option value="new">Не начато</option>
              <option value="wip">В работе</option>
              <option value="done">Готово</option>
            </select>
            <select value={f.who} title="Чьи задачи показывать" onChange={(e) => setF({ ...f, who: e.target.value })}>
              <option value="">Все ответственные</option>
              <option value="me">Мои задачи</option>
              {people.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
            <button className={`chip-toggle${f.overdue ? ' on' : ''}`} onClick={() => setF({ ...f, overdue: !f.overdue })}>
              Просроченные
            </button>
            <div className="grow" />
            <button
              className="btn sm"
              onClick={() => {
                if (!tree) return
                const ids: string[] = []
                walk(tree.roots, (n) => {
                  if (n.children.length) ids.push(n.occ.id)
                })
                setCollapsed(new Set(ids))
              }}
            >
              Свернуть всё
            </button>
            <button className="btn sm" onClick={() => setCollapsed(new Set())}>
              Развернуть всё
            </button>
            <span className="small muted">
              {rows.length} из {kpi?.total ?? 0}
            </span>
          </div>

          <div className="toolbar">
            <span className="small muted">Этапы:</span>
            <select value={f.stage1} onChange={(e) => setF({ ...f, stage1: e.target.value as StageId | 'all' })}>
              {stageOptions}
            </select>
            <select value={f.need1} onChange={(e) => setF({ ...f, need1: e.target.value as Need })}>
              <option value="done">выполнен</option>
              <option value="todo">не выполнен</option>
            </select>
            <span className="small muted">и</span>
            <select value={f.stage2} onChange={(e) => setF({ ...f, stage2: e.target.value as StageId | 'all' })}>
              {stageOptions}
            </select>
            <select value={f.need2} onChange={(e) => setF({ ...f, need2: e.target.value as Need })}>
              <option value="done">выполнен</option>
              <option value="todo">не выполнен</option>
            </select>
            {(f.stage1 !== 'all' || f.stage2 !== 'all' || f.who || f.overdue) && (
              <button className="btn sm" onClick={() => setF({ ...f, stage1: 'all', stage2: 'all', who: '', overdue: false })}>
                Сбросить
              </button>
            )}
          </div>

          {tree && (
            <TreeTable
              rows={rows}
              tree={tree}
              people={people}
              canEdit={canEdit}
              canStructure={canStructure}
              collapsed={collapsed}
              q={f.q.trim()}
              selected={selected}
              related={related}
              flash={flash}
              onSelect={setSelected}
              onToggleCollapse={(id) =>
                setCollapsed((c) => {
                  const n = new Set(c)
                  if (n.has(id)) n.delete(id)
                  else n.add(id)
                  return n
                })
              }
              onToggleStage={onToggleStage}
              onField={onField}
              onQty={onQty}
              onAdd={(parent) => setAdding({ parent })}
              onEdit={(item) => setEditing(item)}
              onMove={(occ) => setMoving(tree.byOcc.get(occ.id) ?? null)}
              onDelete={(node) => setDeleting(node)}
              onReorder={onReorder}
              onLink={(occ) => setLinking(occ)}
              onGoTo={goToItem}
            />
          )}

          <LinkedTable rows={linkedRows} onGoTo={goToItem} />
        </>
      )}

      {adding && (
        <AddDialog
          parentName={parentName}
          items={snap.items}
          onClose={() => setAdding(null)}
          onSubmit={(p) => void onAdd(p)}
        />
      )}

      {editing && (
        <EditItemDialog
          item={editing}
          uses={tree?.usesOf.get(editing.id)?.length ?? 1}
          onClose={() => setEditing(null)}
          onSave={onSaveItem}
        />
      )}

      {moving && (
        <MoveDialog
          tree={tree!}
          node={moving}
          onClose={() => setMoving(null)}
          onMove={(pid) => {
            const n = moving
            setMoving(null)
            if (n) void onMoveNode(n, pid)
          }}
        />
      )}

      {linking && (
        <LinkDialog
          items={snap.items}
          currentItemId={linking.item_id}
          linkedId={linking.link_item_id ?? null}
          onClose={() => setLinking(null)}
          onPick={(id) => setLink(linking, id)}
        />
      )}

      {merging && (
        <Confirm
          title="Номер уже занят"
          text={
            <>
              <p>
                Меняли номер <b>{merging.old || '—'}</b> на <b>{merging.draft.designation}</b>. Такой номер уже стоит у
                позиции <b>{merging.target.name}</b>.
              </p>
              <p className="small muted">
                <b>Объединить</b> — если это одна и та же деталь: записи сольются в одну, составы сборок сложатся и
                станут одинаковыми во всех местах.
                <br />
                <b>Обменять</b> — если номера просто перепутаны местами: у этой позиции станет{' '}
                {merging.target.designation}, у второй — {merging.old}.
              </p>
            </>
          }
          onClose={() => setMerging(null)}
          actions={[
            ...(merging.old.trim()
              ? [
                  {
                    label: 'Обменять номера',
                    onClick: () => void doSwap(merging.draft, merging.target, merging.old),
                  },
                ]
              : []),
            {
              label: 'Объединить',
              tone: 'primary' as const,
              onClick: () => void doMerge(merging.draft, merging.target),
            },
          ]}
        />
      )}

      {deleting && (
        <Confirm
          title="Удалить из структуры"
          text={
            <>
              <p>
                <b>{deleting.item.name}</b>
                {deleting.item.designation ? ` (${deleting.item.designation})` : ''} — внутри{' '}
                {subtree(deleting).length - 1} вложенных позиций.
              </p>
              <p className="small muted">
                «Удалить всё» уберёт сборку вместе с содержимым. Из копий этой сборки в других местах компоненты тоже
                исчезнут — состав у одного номера общий. «Поднять» — уберёт только её, а детали перейдут на уровень
                выше.
              </p>
            </>
          }
          onClose={() => setDeleting(null)}
          actions={[
            { label: 'Поднять детали', onClick: () => onDelete('promote') },
            { label: 'Удалить всё', tone: 'danger', onClick: () => onDelete('all') },
          ]}
        />
      )}

      {usage && <UsageDialog tree={tree!} item={usage} onClose={() => setUsage(null)} />}
      {history && <HistoryDialog repo={repo} productId={productId} onClose={() => setHistory(false)} />}

      {toast && <div className={`toast${toast.bad ? ' bad' : ''}`}>{toast.text}</div>}
    </>
  )
}
