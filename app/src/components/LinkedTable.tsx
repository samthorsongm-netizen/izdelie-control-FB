import type { Item } from '../model/types'
import { KIND_LABEL } from '../model/types'

export interface LinkedRow {
  id: string
  item: Item
  target: Item | undefined
  qty: number
  place: string
}

/**
 * Вторая таблица под структурой: компоненты, у которых есть ссылка «относится к»
 * на найденную позицию. Клик по строке — переход к компоненту в дереве.
 */
export function LinkedTable({ rows, onGoTo }: { rows: LinkedRow[]; onGoTo: (itemId: string) => void }) {
  if (!rows.length) return null
  return (
    <div style={{ marginTop: 18 }}>
      <div className="row" style={{ marginBottom: 8 }}>
        <h3 style={{ margin: 0, fontSize: 14 }}>Ссылаются на найденное</h3>
        <span className="small muted" style={{ marginLeft: 8 }}>
          {rows.length}
        </span>
        <span className="small muted" style={{ marginLeft: 8 }}>
          — эти компоненты не входят в состав, а ссылаются на него
        </span>
      </div>
      <div className="table-wrap">
        <table className="grid">
          <thead>
            <tr className="cols">
              <th className="name-col">Наименование</th>
              <th>Тип</th>
              <th className="c">Кол-во</th>
              <th>Ссылается на</th>
              <th>Где стоит</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} onClick={() => onGoTo(r.item.id)} style={{ cursor: 'pointer' }}>
                <td className="name-col">
                  <div className="name-cell">
                    <span className="name-text" style={{ flex: '1 1 auto', minWidth: 0 }} title={r.item.name}>
                      {r.item.name}
                    </span>
                    {r.item.designation && (
                      <span className="designation" style={{ flex: '0 0 auto' }} title={`Номер ТС: ${r.item.designation}`}>
                        {r.item.designation}
                      </span>
                    )}
                  </div>
                </td>
                <td>
                  <span className={`kind ${r.item.kind}`}>{KIND_LABEL[r.item.kind]}</span>
                </td>
                <td className="c">{r.qty}</td>
                <td>{r.target?.name ?? '—'}</td>
                <td className="small muted">{r.place}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
