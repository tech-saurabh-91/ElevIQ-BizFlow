import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

/**
 * 3D sales map: every shop is a bar standing on its GPS spot, as tall as what
 * it bought (grey stub = no bill in the period). Drag to turn, scroll to zoom;
 * hovering a bar calls onHover(point | null).
 */
export function createSalesMap3d(host, points, { onHover, dark } = {}) {
  const width = host.clientWidth || 600;
  const height = host.clientHeight || 420;
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(width, height);
  host.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, width / height, 0.1, 1000);
  camera.position.set(0, 55, 70);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.maxPolarAngle = Math.PI / 2.1;
  controls.minDistance = 15;
  controls.maxDistance = 200;

  scene.add(new THREE.HemisphereLight(0xffffff, dark ? 0x1e293b : 0xcbd5e1, 1.1));
  const sun = new THREE.DirectionalLight(0xffffff, 1.2);
  sun.position.set(30, 60, 20);
  scene.add(sun);

  // Fit the shops into a 60 x 60 board (longitude across, latitude into the screen).
  const lats = points.map((p) => p.lat);
  const lngs = points.map((p) => p.lng);
  const [minLat, maxLat, minLng, maxLng] = [Math.min(...lats), Math.max(...lats), Math.min(...lngs), Math.max(...lngs)];
  const midLat = (minLat + maxLat) / 2;
  const kx = Math.cos((midLat * Math.PI) / 180);
  const span = Math.max((maxLng - minLng) * kx, maxLat - minLat, 0.005);
  const scale = 60 / span;
  const at = (p) => [((p.lng - (minLng + maxLng) / 2) * kx) * scale, -(p.lat - midLat) * scale];

  const board = new THREE.Mesh(new THREE.PlaneGeometry(70, 70), new THREE.MeshStandardMaterial({ color: dark ? 0x0f172a : 0xf1f5f9, roughness: 1 }));
  board.rotation.x = -Math.PI / 2;
  scene.add(board);
  const grid = new THREE.GridHelper(70, 14, dark ? 0x334155 : 0xcbd5e1, dark ? 0x1e293b : 0xe2e8f0);
  grid.position.y = 0.01;
  scene.add(grid);

  const top = Math.max(...points.map((p) => p.value), 1);
  const bars = [];
  const geo = new THREE.BoxGeometry(1, 1, 1);
  points.forEach((p) => {
    const share = p.value / top;
    const h = p.value > 0 ? 1 + share * 24 : 0.4;
    const color = p.value > 0 ? new THREE.Color().setHSL(0.38, 0.6, 0.62 - share * 0.3) : new THREE.Color(0x94a3b8);
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color, roughness: 0.5 }));
    const [x, z] = at(p);
    mesh.scale.set(2.2, h, 2.2);
    mesh.position.set(x, h / 2, z);
    mesh.userData.point = p;
    mesh.userData.color = color.clone();
    scene.add(mesh);
    bars.push(mesh);
  });

  const ray = new THREE.Raycaster();
  const mouse = new THREE.Vector2();
  let hovered = null;
  const onMove = (e) => {
    const r = renderer.domElement.getBoundingClientRect();
    mouse.x = ((e.clientX - r.left) / r.width) * 2 - 1;
    mouse.y = -((e.clientY - r.top) / r.height) * 2 + 1;
    ray.setFromCamera(mouse, camera);
    const hit = ray.intersectObjects(bars)[0]?.object || null;
    if (hit === hovered) return;
    if (hovered) hovered.material.color.copy(hovered.userData.color);
    hovered = hit;
    if (hovered) hovered.material.color.set(0x6366f1);
    onHover?.(hovered ? { ...hovered.userData.point, x: e.clientX - r.left, y: e.clientY - r.top } : null);
  };
  renderer.domElement.addEventListener('pointermove', onMove);

  const onResize = () => {
    const w = host.clientWidth || width;
    const h = host.clientHeight || height;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
  };
  const observer = new ResizeObserver(onResize);
  observer.observe(host);

  let frame = 0;
  const loop = () => {
    controls.update();
    renderer.render(scene, camera);
    frame = requestAnimationFrame(loop);
  };
  loop();

  return () => {
    cancelAnimationFrame(frame);
    observer.disconnect();
    renderer.domElement.removeEventListener('pointermove', onMove);
    controls.dispose();
    bars.forEach((b) => b.material.dispose());
    geo.dispose();
    board.geometry.dispose();
    board.material.dispose();
    grid.geometry.dispose();
    renderer.dispose();
    renderer.domElement.remove();
  };
}
