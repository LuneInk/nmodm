import { memo, useId } from 'react'
import type { BuiltinGameId } from '../../../shared/games'

// Original layered landscapes. All shapes are seeded, so the silhouettes remain
// stable across refreshes, window resizes and language changes.
const palettes: Record<BuiltinGameId, string[]> = {
  nightreign: ['#111c32', '#405f97', '#9ec9ef', '#e1f4ff', '#4a709c', '#304e79', '#192f52', '#101f34', '#0b1525'],
  'elden-ring': ['#15211f', '#66674c', '#eabe72', '#fff0ba', '#85734a', '#5b5841', '#374438', '#1c302e', '#101d20'],
  sekiro: ['#32212c', '#a3564e', '#f5b787', '#ffdfb5', '#9b594a', '#6c4643', '#512f38', '#301f2b', '#19151e'],
  ds3: ['#241e2b', '#8f5349', '#f39554', '#ffcb87', '#995741', '#6b4036', '#4a2b2d', '#2b1b24', '#160f18'],
  armoredcore6: ['#0e2330', '#406573', '#8dd6d6', '#d9fff3', '#457a81', '#2e535c', '#1a3943', '#142b35', '#0b1b24'],
}
type Point = [number, number]
const fixed = (n: number) => Math.round(n * 10) / 10
function terrain(points: Point[], seed: number) {
  const random = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return seed / 4294967296
  }
  function segment([x, y]: Point, [a, b]: Point, depth: number): string {
    if (depth <= 0) return 'L' + fixed(a) + ' ' + fixed(b)
    const mid: Point = [(x + a) / 2, (y + b) / 2 + (random() - 0.5) * (a - x) * 0.24]
    return segment([x, y], mid, depth - 1) + segment(mid, [a, b], depth - 1)
  }
  return (
    'M' +
    points[0].join(' ') +
    points
      .slice(1)
      .map((p, i) => segment(points[i], p, 5))
      .join('') +
    'V290H0Z'
  )
}
function Pines({ x, y, h, color }: { x: number; y: number; h: number; color: string }) {
  return (
    <path
      fill={color}
      transform={'translate(' + x + ' ' + y + ') scale(' + h / 100 + ')'}
      d="M0-100 -4-78 -2-79 -10-61 -5-63 -15-42 -8-44 -21-20 -12-24 -24-4 -3-8 -3 3 3 3 3-8 23-4 11-22 19-19 7-45 13-42 5-64 9-61 2-79 4-78Z"
    />
  )
}
function Citadel({ base, light }: { base: string; light: string }) {
  return (
    <g fill={base}>
      <path d="M774 189V168H784V159H792V145H807V128H842V139H855V154H875V169H884V183H895V199Z" />
      {[
        [786, 168, 30, 7],
        [797, 156, 42, 9],
        [809, 148, 53, 8],
        [823, 145, 82, 12],
        [837, 140, 45, 7],
        [849, 150, 65, 8],
        [861, 161, 37, 10],
        [874, 171, 46, 6],
        [881, 183, 21, 6],
      ].map(([x, y, h, w]) => (
        <g key={x} transform={'translate(' + x + ' ' + y + ')'}>
          <path
            d={'M0 4V-' + h * 0.64 + 'h-1L' + w / 2 + ' -' + h + ' ' + (w + 1) + ' -' + h * 0.64 + 'H' + w + 'V4Z'}
          />
          <path d={'M' + w / 2 + ' -' + (h - 5) + 'v-6'} stroke={base} strokeWidth=".7" />
          <path d={'M2 -' + h * 0.55 + 'v3m' + (w - 4) + ' 6v3'} stroke={light} strokeWidth=".9" opacity=".83" />
        </g>
      ))}
      <path d="M830 79v-26l15 4-8 2 3 2-10-1" stroke={base} strokeWidth=".8" />
    </g>
  )
}
function Pagoda({ color }: { color: string }) {
  return (
    <g fill={color}>
      <path d="M797 185V124H843V185ZM820 52V82" stroke={color} strokeWidth="2" />
      {[0, 1, 2, 3].map((i) => (
        <g key={i} transform={'translate(820 ' + (79 + 22 * i) + ') scale(' + (0.65 + i * 0.15) + ' 1)'}>
          <path d="M0-12Q-23 7-40 2L-35 7L-24 10V23H24V10L35 7L40 2Q22 7 0-12Z" />
          <path d="M-18 11v6M-13 11v6M13 11v6M18 11v6" stroke="#efb78d" opacity=".7" strokeWidth="2" />
        </g>
      ))}
    </g>
  )
}
function Skyline({ color }: { color: string }) {
  return (
    <g fill={color} stroke={color} strokeWidth=".8">
      {[
        [758, 118, 13],
        [774, 93, 9],
        [791, 139, 22],
        [819, 74, 11],
        [834, 53, 6],
        [846, 103, 15],
        [867, 128, 24],
        [893, 115, 12],
        [913, 87, 16],
      ].map(([x, y, w]) => (
        <g key={x}>
          <path d={'M' + x + ' ' + y + 'h' + w + 'V192H' + x + 'Z'} />
          <path d={'M' + (x + 4) + ' ' + y + 'v-22m3 22v-9'} />
          <path d={'M' + (x + 2) + ' ' + (y + 7) + 'h' + (w - 4)} stroke="#97ecfd" />
        </g>
      ))}
      <path
        d="M710 150L929 99 968 91M710 153L929 102 968 94M876 130V58L941 53 952 57H878M878 57 895 44 931 55M914 57V80"
        fill="none"
      />
    </g>
  )
}
function Canopy({ light }: { light: string }) {
  return (
    <g>
      <path
        d="M811 187C828 144 805 123 811 102L782 76 805 91 794 66 816 92 824 59 822 99 850 70 828 103 865 88C814 123 823 134 837 185Z"
        fill="#655839"
      />
      {Array.from({ length: 145 }, (_, i) => {
        const a = i * 2.399,
          b = Math.sqrt(i / 145)
        return (
          <ellipse
            key={i}
            cx={820 + Math.cos(a) * 82 * b}
            cy={68 + Math.sin(a) * 34 * b + 7 * Math.sin(i * 8)}
            rx={3 + (i % 17)}
            ry={2 + (i % 7)}
            fill={i % 4 === 0 ? light : i % 3 ? '#f2c25e' : '#bb8e3c'}
            opacity={0.25 + (i % 6) / 10}
          />
        )
      })}
    </g>
  )
}
export default memo(function GameLandscape({ game }: { game: BuiltinGameId }) {
  const gid = 'sky' + useId().replace(/:/g, '')
  const [night, dusk, haze, light, mist, far, near, ridge, shade] = palettes[game]
  const gold = game === 'elden-ring',
    tech = game === 'armoredcore6',
    moon = game === 'nightreign'
  return (
    <svg className="game-landscape" viewBox="0 0 1040 280" aria-hidden preserveAspectRatio="xMaxYMid slice">
      <defs>
        <linearGradient id={gid} x2="0" y2="1">
          <stop stopColor={night} />
          <stop offset=".43" stopColor={dusk} />
          <stop offset=".72" stopColor={haze} />
          <stop offset="1" stopColor={dusk} />
        </linearGradient>
        <radialGradient id={gid + 'halo'}>
          <stop stopColor={light} stopOpacity=".87" />
          <stop offset=".4" stopColor={haze} stopOpacity=".48" />
          <stop offset="1" stopColor={haze} stopOpacity="0" />
        </radialGradient>
        <linearGradient id={gid + 'veil'}>
          <stop stopColor="#151d2b" />
          <stop offset=".23" stopColor="#151d2b" stopOpacity=".98" />
          <stop offset=".52" stopColor="#151d2b" stopOpacity=".54" />
          <stop offset=".8" stopColor="#151d2b" stopOpacity=".05" />
        </linearGradient>
      </defs>
      <rect width="1040" height="280" fill={'url(#' + gid + ')'} />
      <ellipse cx={gold ? 818 : 733} cy="102" rx="249" ry="171" fill={'url(#' + gid + 'halo)'} />
      {Array.from({ length: 96 }, (_, i) => (
        <circle
          key={i}
          cx={377 + ((i * 349) % 662)}
          cy={5 + ((i * 53) % 134)}
          fill={light}
          opacity={0.15 + (i % 8) * 0.07}
          r={i % 9 === 0 ? 1.2 : 0.55}
        />
      ))}
      {!gold && !tech && (
        <g className="hero-orb">
          <circle cx="730" cy="97" r="46" fill={light} opacity=".93" />
          {moon && (
            <>
              <circle cx="730" cy="97" r="55" fill="none" stroke={light} strokeWidth=".65" opacity=".5" />
              <path d="M730 23v21m0 105v19M655 97h21m108 0h22" stroke={light} opacity=".5" />
            </>
          )}
        </g>
      )}
      {Array.from({ length: 12 }, (_, i) => (
        <path
          key={i}
          fill={haze}
          opacity=".22"
          d={'M' + (405 + ((i * 103) % 545)) + ' ' + (42 + i * 9) + 'q33-3 56-2l29-1 64 2-92 2h-33z'}
        />
      ))}
      <path
        d={terrain(
          [
            [240, 90],
            [440, 144],
            [551, 84],
            [604, 122],
            [650, 108],
            [739, 146],
            [812, 112],
            [916, 136],
            [974, 58],
            [1040, 104],
          ],
          18
        )}
        fill={mist}
        opacity=".74"
      />
      <path
        d={terrain(
          [
            [250, 128],
            [480, 80],
            [553, 140],
            [618, 115],
            [691, 163],
            [778, 150],
            [850, 122],
            [888, 146],
            [930, 111],
            [963, 134],
            [1040, 88],
          ],
          95
        )}
        fill={far}
      />
      <path d="M552 173L742 139 843 159 1034 130 1040 220 558 226Z" fill={haze} opacity=".15" />
      {gold ? (
        <Canopy light={light} />
      ) : tech ? (
        <Skyline color={near} />
      ) : game === 'sekiro' ? (
        <Pagoda color={near} />
      ) : (
        <Citadel base={near} light={light} />
      )}
      <path
        d={terrain(
          [
            [235, 119],
            [368, 84],
            [527, 145],
            [637, 183],
            [723, 202],
            [769, 182],
            [810, 157],
            [850, 163],
            [883, 183],
            [924, 173],
            [991, 137],
            [1040, 149],
          ],
          21
        )}
        fill={near}
      />
      <path
        d={terrain(
          [
            [220, 171],
            [479, 139],
            [651, 215],
            [765, 224],
            [822, 213],
            [906, 186],
            [985, 179],
            [1040, 146],
          ],
          539
        )}
        fill={ridge}
      />
      {Array.from({ length: 63 }, (_, i) => {
        const x = 468 + ((i * 137) % 590),
          y = x < 750 ? 155 + (x - 470) * 0.34 : 252 - (x - 750) * 0.34
        return <Pines key={i} x={x} y={y + (i % 16)} h={10 + ((i * 11) % 39)} color={ridge} />
      })}
      <path
        d={terrain(
          [
            [230, 176],
            [503, 164],
            [632, 216],
            [726, 237],
            [843, 253],
            [930, 217],
            [981, 207],
            [1040, 161],
          ],
          664
        )}
        fill={shade}
      />
      {[
        [511, 193, 86],
        [542, 206, 49],
        [563, 212, 66],
        [599, 218, 35],
        [878, 263, 45],
        [919, 236, 67],
        [951, 236, 88],
        [974, 218, 74],
        [1004, 211, 117],
        [1027, 197, 152],
      ].map(([x, y, h]) => (
        <Pines key={x} x={x} y={y} h={h} color={shade} />
      ))}
      {!tech &&
        [0, 1, 2, 3, 4].map((i) => (
          <path
            key={i}
            transform={
              'translate(' +
              (604 + i * 13) +
              ' ' +
              (68 - 4 * i + Math.sin(i * 4) * 8) +
              ') scale(' +
              (0.3 + (i % 3) * 0.13) +
              ')'
            }
            d="M-9-3Q-3-3 0 2Q4-3 10-4Q4-1 0 6Q-3 0-9-3"
            fill={near}
          />
        ))}
      <rect width="1040" height="280" fill={'url(#' + gid + 'veil)'} />
    </svg>
  )
})
