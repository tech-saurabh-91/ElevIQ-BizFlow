import { useEffect, useRef, useState } from 'react';
import { Box, Map as MapIcon } from 'lucide-react';
import { cn } from '@/utils/cn';

/**
 * Shops on a map: a 2D street map (OpenStreetMap) with a pin per shop sized
 * and coloured by what it bought, or a 3D view where each shop is a bar.
 * Both libraries load only when the map is shown.
 */
export default function SalesMap({ points = [], money }) {
  const [mode, setMode] = useState('2d');
  const host = useRef(null);
  const [hover, setHover] = useState(null);
  const [failed, setFailed] = useState(false);
  // The page makes a new formatter each render; the map must not rebuild for that.
  const moneyRef = useRef(money);
  moneyRef.current = money;

  useEffect(() => {
    const el = host.current;
    if (!el || !points.length) return undefined;
    let cleanup = () => {};
    let gone = false;
    setFailed(false);
    setHover(null);
    const dark = document.documentElement.classList.contains('dark');
    (async () => {
      try {
        if (mode === '3d') {
          const { createSalesMap3d } = await import('./salesMap3d.js');
          if (!gone) cleanup = createSalesMap3d(el, points, { onHover: setHover, dark });
          return;
        }
        const [{ default: L }] = await Promise.all([import('leaflet'), import('leaflet/dist/leaflet.css')]);
        if (gone) return;
        const map = L.map(el, { scrollWheelZoom: false, attributionControl: true });
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
          maxZoom: 19,
          attribution: '&copy; OpenStreetMap contributors',
        }).addTo(map);
        const top = Math.max(...points.map((p) => p.value), 1);
        const layer = L.featureGroup(
          points.map((p) => {
            const share = p.value / top;
            const marker = L.circleMarker([p.lat, p.lng], {
              radius: p.value > 0 ? 6 + Math.sqrt(share) * 16 : 5,
              color: '#fff',
              weight: 1.5,
              fillColor: p.value > 0 ? `hsl(145, 60%, ${55 - share * 25}%)` : '#94a3b8',
              fillOpacity: 0.85,
            });
            const box = document.createElement('div');
            const title = document.createElement('strong');
            title.textContent = p.name;
            const line = document.createElement('div');
            line.textContent = [p.city, p.salesman].filter(Boolean).join(' · ');
            const sales = document.createElement('div');
            sales.textContent = p.value > 0 ? `${moneyRef.current(p.value)} · ${p.bills} bill(s)` : 'No bill in the period';
            box.append(title, line, sales);
            return marker.bindPopup(box);
          })
        ).addTo(map);
        map.fitBounds(layer.getBounds().pad(0.15), { maxZoom: 15 });
        cleanup = () => map.remove();
      } catch {
        if (!gone) setFailed(true);
      }
    })();
    return () => {
      gone = true;
      cleanup();
    };
  }, [mode, points]);

  if (!points.length) {
    return <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">No shop has a location yet. Add GPS to customers to see them on the map.</p>;
  }

  return (
    <section className="overflow-hidden rounded-2xl border bg-card shadow-sm">
      <div className="flex items-center justify-between gap-2 border-b px-4 py-2.5">
        <p className="text-sm text-muted-foreground">
          {points.length} shops · {mode === '3d' ? 'drag to turn, scroll to zoom, point at a bar' : 'click a pin for details'}
        </p>
        <div className="inline-flex rounded-lg border p-0.5" role="group" aria-label="Map view">
          {[
            ['2d', 'Map', MapIcon],
            ['3d', '3D', Box],
          ].map(([m, label, Icon]) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => setMode(m)}
              className={cn('inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium', mode === m ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground')}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="relative">
        <div key={mode} ref={host} className="h-[420px] w-full" data-testid="sales-map" />
        {failed && <p className="absolute inset-0 flex items-center justify-center bg-card/90 text-sm text-muted-foreground">The map could not load. Check the internet connection.</p>}
        {mode === '3d' && hover && (
          <div className="pointer-events-none absolute z-10 rounded-lg border bg-popover px-2.5 py-1.5 text-xs shadow" style={{ left: hover.x + 12, top: hover.y + 12 }}>
            <p className="font-semibold">{hover.name}</p>
            <p className="text-muted-foreground">{[hover.city, hover.salesman].filter(Boolean).join(' · ')}</p>
            <p>{hover.value > 0 ? `${money(hover.value)} · ${hover.bills} bill(s)` : 'No bill in the period'}</p>
          </div>
        )}
      </div>
    </section>
  );
}
