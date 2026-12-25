import { describe, it, expect, beforeEach } from 'vitest';
import * as THREE from 'three';
import {
  PRIMITIVE_3D_ITEMS,
  Primitive3DType,
  createPrimitive3DGeometry,
  createPrimitive3DObject,
} from '../primitives3D';
import { store3DActions, use3DStore } from '../../stores';

describe('3D Primitives Builder & Store Integration', () => {
  beforeEach(() => {
    store3DActions.resetSceneMeta();
  });

  it('exposes cube, sphere, capsule, cylinder, and pyramid primitives', () => {
    expect(PRIMITIVE_3D_ITEMS.map((p) => p.type)).toEqual([
      'cube',
      'sphere',
      'capsule',
      'cylinder',
      'pyramid',
    ]);
  });

  it.each<Primitive3DType>(['cube', 'sphere', 'capsule', 'cylinder', 'pyramid'])(
    'creates a valid floor-aligned %s primitive mesh ready for shading and shadows',
    (type) => {
      const { group, mesh, displayName } = createPrimitive3DObject(type);

      expect(displayName.length).toBeGreaterThan(0);
      expect(group.children).toContain(mesh);
      expect(mesh.isMesh).toBe(true);
      expect(mesh.castShadow).toBe(true);
      expect(mesh.receiveShadow).toBe(true);
      expect(mesh.userData.hasCustomMaterial).toBe(false);
      expect(mesh.userData.primitiveType).toBe(type);
      expect(mesh.userData.origGeometry).toBe(mesh.geometry);
      expect(mesh.userData.origMaterial).toBe(mesh.material);

      const posAttr = mesh.geometry.getAttribute('position');
      const normAttr = mesh.geometry.getAttribute('normal');
      expect(posAttr).toBeDefined();
      expect(posAttr.count).toBeGreaterThan(0);
      expect(normAttr).toBeDefined();
      expect(normAttr.count).toBe(posAttr.count);

      group.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(group);
      const center = new THREE.Vector3();
      const size = new THREE.Vector3();
      box.getCenter(center);
      box.getSize(size);

      expect(box.min.y).toBeCloseTo(0, 4);
      expect(center.x).toBeCloseTo(0, 4);
      expect(center.z).toBeCloseTo(0, 4);
      expect(size.x).toBeGreaterThan(0.5);
      expect(size.y).toBeGreaterThan(0.5);
      expect(size.z).toBeGreaterThan(0.5);

      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
  );

  it('builds pyramid with flat non-indexed normals so triangular facets remain crisp', () => {
    const geom = createPrimitive3DGeometry('pyramid');
    expect(geom.index).toBeNull();
    expect(geom.getAttribute('normal')).toBeDefined();
    geom.dispose();
  });

  it('tracks active primitive kind in use3DStore and clears it when switching to an imported model', () => {
    store3DActions.setLoadedModel('Capsule', 'primitive', false, 'capsule');
    expect(use3DStore.getState().loadedModelName).toBe('Capsule');
    expect(use3DStore.getState().modelKind).toBe('primitive');
    expect(use3DStore.getState().activePrimitiveType).toBe('capsule');

    store3DActions.setLoadedModel('hero.glb', 'imported', false);
    expect(use3DStore.getState().modelKind).toBe('imported');
    expect(use3DStore.getState().activePrimitiveType).toBeNull();

    store3DActions.setLoadedModel('Pyramid', 'primitive', false, 'pyramid');
    store3DActions.resetSceneMeta();
    expect(use3DStore.getState().modelKind).toBe('none');
    expect(use3DStore.getState().activePrimitiveType).toBeNull();
  });
});
