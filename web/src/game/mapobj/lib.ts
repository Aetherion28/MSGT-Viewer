// What the map objects of MapObjBianco.cpp and its neighbours share: MarioUtil/MathUtil.hpp's
// rotation matrices, MapObjLib.cpp's helpers that aren't in base.ts (the water drop queries,
// makeRootMtxRot*, getVerticalVecToTargetXZ, TMapObjLibWave, TMapObjMessenger), the root and
// joint matrices a map object writes itself (J3DModel::setAnmMtx: for the viewer, its base
// matrix or its joints' local matrices), MoveBG/MapObjWave.cpp (gpMapObjWave, the sea's height),
// the stream cubes (gpCubeStream over tables.bin's 流れキューブテーブル) and the Mario queries
// (SMS_GetMario*, TWaterGun) as the Mario the stage has can answer them.

import { fmadd as fmaddX } from '../player/fmath.js';
import { mat4 } from 'gl-matrix';
import { fr, V3, Mtx, mtx, MsSin, MsCos, MsRandF, sinf, cosf, HALF_PI_F, mslSinf, mslCosf, jgNormalize } from '../math.js';
import { fmadd as FMA, fmsub as FMS, fnmsub as FNMS } from '../player/fmath.js';
import { vNormMs, vNorm } from '../vecops.js';
import { World, NameRef, Stream, HitActor, LiveActor, parseSceneBin, SceneNode, CUE_MOVE, readParams } from '../engine.js';
import { isPointInCube } from '../mapwire.js';
import { inStreamCube as inStreamCubeL } from '../mapwarp.js';
import { Skeleton, jointMatrices, jointMatricesExact } from '../skeleton.js';
import type { BGCheckData } from '../collision.js';
import { register } from '../scene.js';
import type { MapObjBase } from './base.js';

// ---------------------------------------------------------------- matrices (row-major 3x4: m[r * 4 + c])
/** MsMtxSetRotX */
export function MsMtxSetRotX(m: Mtx, deg: number) {
    const s = MsSin(deg), c = MsCos(deg);
    m[0] = 1; m[1] = 0; m[2] = 0; m[3] = 0;
    m[4] = 0; m[5] = c; m[6] = -s; m[7] = 0;
    m[8] = 0; m[9] = s; m[10] = c; m[11] = 0;
}
/** MsMtxSetRotY */
export function MsMtxSetRotY(m: Mtx, deg: number) {
    const s = MsSin(deg), c = MsCos(deg);
    m[0] = c; m[1] = 0; m[2] = s; m[3] = 0;
    m[4] = 0; m[5] = 1; m[6] = 0; m[7] = 0;
    m[8] = -s; m[9] = 0; m[10] = c; m[11] = 0;
}
/** MsMtxSetRotZ */
export function MsMtxSetRotZ(m: Mtx, deg: number) {
    const s = MsSin(deg), c = MsCos(deg);
    m[0] = c; m[1] = -s; m[2] = 0; m[3] = 0;
    m[4] = s; m[5] = c; m[6] = 0; m[7] = 0;
    m[8] = 0; m[9] = 0; m[10] = 1; m[11] = 0;
}
/**
 * PSMTXConcat(a, b, out): out = a * b (out may be a or b). The paired-single code (dolphin mtx.c):
 * per element ps_muls0, ps_madds1, ps_madds0 (b0j a0, + b1j a1, + b2j a2, each rounded to f32),
 * the translation column then ps_madds1 by Unit01 (+ 1 * a3).
 */
export function MTXConcat(a: Mtx, b: Mtx, out: Mtx) {
    const r = new Float64Array(12);
    for (let i = 0; i < 3; i++) {
        const a0 = a[i * 4], a1 = a[i * 4 + 1], a2 = a[i * 4 + 2];
        for (let j = 0; j < 4; j++) {
            // (each ps_madds rounds once: an exact fused multiply-add, not a double sum rounded to single)
            let v = fmaddX(b[8 + j], a2, fmaddX(b[4 + j], a1, fr(b[j] * a0)));
            if (j === 3) v = fr(a[i * 4 + 3] + v);
            r[i * 4 + j] = v;
        }
    }
    out.set(r);
    return out;
}
/**
 * JGeometry::TRotation3::setRotate(axis, angle) (JGRotation3.hpp), as TMapObjBase::makeMtxRotByAxis
 * (MapObjLib.cpp), TMapObjBall's roll (MapObjBall.cpp) and the other game code that builds a
 * TPosition3f by axis and angle use it -- not the SDK's PSMTXRotAxisRad. Its axis goes through
 * TVec3::normalize (setLength: a vector with squared length <= epsilon() becomes zero, so a zero
 * axis gives the identity, where PSVECNormalize would give NaN); its sin / cos are game code's,
 * MSL's sinf / cosf (JP 0x80087104 / 0x80086F70); f11 = 1 - cos.
 * The rotation only: the translation column is zero.
 */
export function rotationSetRotate(m: Mtx, ax: V3, rad: number) {
    const n = jgNormalize(ax.clone());
    const s = mslSinf(rad), c = mslCosf(rad), t = fr(1 - c);
    const x = n.x, y = n.y, z = n.z;
    const tx = fr(t * x), ty = fr(t * y);
    // (JP 0x8019193C / 0x80357848: the diagonal is fmadds; every off-diagonal entry is two fmuls and a
    // separate fadds / fsubs, not fused)
    const txy = fr(tx * y), txz = fr(tx * z), tyz = fr(ty * z), sx = fr(s * x), sy = fr(s * y), sz = fr(s * z);
    m[0] = FMA(t, fr(x * x), c); m[1] = fr(txy - sz); m[2] = fr(txz + sy); m[3] = 0;
    m[4] = fr(txy + sz); m[5] = FMA(t, fr(y * y), c); m[6] = fr(tyz - sx); m[7] = 0;
    m[8] = fr(txz - sy); m[9] = fr(tyz + sx); m[10] = FMA(t, fr(z * z), c); m[11] = 0;
    return m;
}
/**
 * PSMTXRotAxisRad (dolphin mtx.c): sinf/cosf of rad, PSVECNormalize of the axis, then its
 * paired-single asm, every product and sum a single-precision rounding, in its order:
 * t = 1 - cos; tx = x*t, ty = y*t, tz = z*t; txy = tx*y, txx = tx*x, tyy = ty*y, txz = tx*z,
 * tyz = ty*z, tzz = tz*z; xs = x*s, ys = y*s; then m[1] = fnmsubs(z, s, txy) and m[4] =
 * fmadds(z, s, txy) (fused), every other entry a ps_sum (txx + c, txz + ys, ...).
 */
export function MTXRotAxisRad(m: Mtx, ax: V3, rad: number) {
    // (mtx.c is C: its sinf / cosf are MSL's single-precision trigf.c, not math.h's C++ inline double ones)
    const s = mslSinf(rad), c = mslCosf(rad), t = fr(1 - c);
    const n = vNorm(ax.clone());
    const x = n.x, y = n.y, z = n.z;
    const tx = fr(x * t), ty = fr(y * t), tz = fr(z * t);
    const txy = fr(tx * y), tyy = fr(ty * y), txx = fr(tx * x), txz = fr(tx * z), tyz = fr(ty * z), tzz = fr(tz * z);
    const xs = fr(x * s), ys = fr(y * s);
    m[0] = fr(txx + c); m[1] = FNMS(z, s, txy); m[2] = fr(txz + ys); m[3] = 0;
    m[4] = FMA(z, s, txy); m[5] = fr(c + tyy); m[6] = fr(tyz - xs); m[7] = 0;
    m[8] = fr(txz - ys); m[9] = fr(xs + tyz); m[10] = fr(tzz + c); m[11] = 0;
    return m;
}
/** MsVECNormalize: the raw frsqrte estimate, no Newton step, no zero guard -- not a Math.sqrt-based normalize. */
export function normalize(v: V3) { return vNormMs(v); }
const toMat4 = (m: Mtx) => mat4.fromValues(m[0], m[4], m[8], 0, m[1], m[5], m[9], 0, m[2], m[6], m[10], 0, m[3], m[7], m[11], 1);

/** TMapObjBase::makeRootMtxRotZ / RotY / RotX (sinf of the degrees; the Y offset taken off) */
export function makeRootMtxRot(o: MapObjBase, axis: 'x' | 'y' | 'z'): Mtx {
    const m = mtx(), a = fr(o.rot[axis] * fr(0.017453294)), s = mslSinf(a), c = mslCosf(a);
    if (axis === 'z') { m[0] = c; m[1] = -s; m[4] = s; m[5] = c; }
    else if (axis === 'y') { m[0] = c; m[2] = s; m[8] = -s; m[10] = c; }
    else { m[5] = c; m[6] = -s; m[9] = s; m[10] = c; }
    m[3] = o.pos.x; m[7] = fr(o.pos.y - o.yOffset); m[11] = o.pos.z;
    return m;
}

/**
 * getModel()->setAnmMtx(0, m) / writing getAnmMtx(0) on a model whose animation calc is off: the
 * root joint's matrix is m (base.ts's anmMtx0, what rootMtx() gives the collision); the viewer
 * draws the model from baseTR x scale, so baseTR becomes m without the scale.
 */
export function setRootMtx(o: MapObjBase, m: Mtx) {
    o.anmMtx0 = Float64Array.from(m);
    const s = o.scale, B = o.baseTR;
    const ix = s.x ? 1 / s.x : 1, iy = s.y ? 1 / s.y : 1, iz = s.z ? 1 / s.z : 1;
    B[0] = m[0] * ix; B[1] = m[1] * iy; B[2] = m[2] * iz; B[3] = m[3];
    B[4] = m[4] * ix; B[5] = m[5] * iy; B[6] = m[6] * iz; B[7] = m[7];
    B[8] = m[8] * ix; B[9] = m[9] * iy; B[10] = m[10] * iz; B[11] = m[11];
}

/** The rest pose's joint matrices of the actor's model (J3DModel::calc with no animation): row-major 3x4. */
export function restJointMtx(o: LiveActor, j: number): Mtx | null {
    const a = o.mactor;
    if (!a) return null;
    const sk = Skeleton.of(a.data.files.scene(a.model));
    if (!sk || j < 0 || j >= sk.names.length) return null;
    const W = jointMatricesExact(sk, null, 0, o.baseTR, [o.scale.x, o.scale.y, o.scale.z]);   // (J3DMtxCalc's rest pose, the game's rounding)
    const w = W[j], m = mtx();
    m[0] = w[0]; m[1] = w[4]; m[2] = w[8]; m[3] = w[12];
    m[4] = w[1]; m[5] = w[5]; m[6] = w[9]; m[7] = w[13];
    m[8] = w[2]; m[9] = w[6]; m[10] = w[10]; m[11] = w[14];
    return m;
}
/** J3DVertexData::getVtxNum: how many positions a BMD's VTX1 holds (its position array's size by its format) */
export function vtxPosCount(b: Uint8Array | null): number {
    if (!b) return 0;
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let o = 0x20;
    while (o + 8 <= b.length) {
        const tag = String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]), size = v.getUint32(o + 4);
        // J3DVertexData::mVtxNum is the model file's own count (J3DModelInfoBlock::mVtxNum, INF1 + 0x10), not the position
        // array's size: the array is padded to 32 bytes, so its size can be a few vertices more
        if (tag === 'INF1') return v.getUint32(o + 0x10);
        if (tag === 'VTX1') {
            const fmt = o + v.getUint32(o + 8);
            const offs: number[] = [];
            for (let i = 0; i < 13; i++) offs.push(v.getUint32(o + 0xC + i * 4));
            let comp = 3, type = 4;
            for (let f = fmt; f + 16 <= o + size; f += 16) {
                const attr = v.getUint32(f);
                if (attr === 0xFF) break;
                if (attr === 9) { comp = v.getUint32(f + 4) === 0 ? 2 : 3; type = v.getUint32(f + 8); break; }
            }
            const pos = offs[0];
            if (!pos) return 0;
            const next = Math.min(size, ...offs.filter((x) => x > pos));
            const bytes = type === 4 ? 4 : type >= 2 ? 2 : 1;
            return Math.trunc((next - pos) / (comp * bytes));
        }
        if (!size) break;
        o += size;
    }
    return 0;
}
/**
 * The BMD's VTX1 position array as TTrembleModelEffect::init reads it: only when the format list's
 * first entry is GX_VA_POS (the game's loop breaks after the first entry), GX_S16 (3: with its frac)
 * or GX_F32 (4); else null.
 */
export function vtxPosArray(b: Uint8Array | null): { f32: boolean; frac: number; data: Int16Array | Float32Array } | null {
    if (!b) return null;
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const n = vtxPosCount(b);
    let o = 0x20;
    while (o + 8 <= b.length) {
        const tag = String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]), size = v.getUint32(o + 4);
        if (tag === 'VTX1') {
            const f = o + v.getUint32(o + 8), pos = o + v.getUint32(o + 0xC);
            if (v.getUint32(f) !== 9) return null;
            const type = v.getUint32(f + 8), frac = v.getUint8(f + 12);
            if (type === 3) { const d = new Int16Array(n * 3); for (let i = 0; i < d.length; i++) d[i] = v.getInt16(pos + i * 2); return { f32: false, frac, data: d }; }
            if (type === 4) { const d = new Float32Array(n * 3); for (let i = 0; i < d.length; i++) d[i] = v.getFloat32(pos + i * 4); return { f32: true, frac: 0, data: d }; }
            return null;
        }
        if (!size) break;
        o += size;
    }
    return null;
}
export function jointCount(o: LiveActor) {
    const a = o.mactor;
    const sk = a ? Skeleton.of(a.data.files.scene(a.model)) : null;
    return sk ? sk.names.length : 0;
}

/**
 * getModel()->setAnmMtx(j, m) for some joints (their world matrices): the viewer's joint callback
 * takes each joint's matrix in its parent's (LiveActor.locals, as TBossPakkun's), worked out here
 * from the rest pose with the joints given replaced; the others ride their parents.
 */
export function setJointWorlds(o: LiveActor, worlds: Map<number, Mtx>) {
    const a = o.mactor;
    if (!a) return;
    const sk = Skeleton.of(a.data.files.scene(a.model));
    if (!sk) return;
    const sc: [number, number, number] = [o.scale.x, o.scale.y, o.scale.z];
    const R = restLocals(o, sk, sc);
    const B = o.baseTR;
    const root = mat4.fromValues(B[0], B[4], B[8], 0, B[1], B[5], B[9], 0, B[2], B[6], B[10], 0, B[3], B[7], B[11], 1);
    mat4.scale(root, root, sc);
    const F: mat4[] = [], L: mat4[] = ((o as any).locals as mat4[]) || [];
    const inv = mat4.create();
    for (const j of sk.order) {
        const p = sk.parent[j];
        const parentNow = p >= 0 ? F[p] : root;
        L[j] = L[j] || mat4.create();
        const ov = worlds.get(j);
        if (ov) {
            F[j] = toMat4(ov);
            mat4.invert(inv, parentNow);
            mat4.mul(L[j], inv, F[j]);
        } else {
            // the rest local on the parent as it is now
            mat4.copy(L[j], R[j]);
            F[j] = mat4.mul(F[j] || mat4.create(), parentNow, R[j]);
        }
    }
    (o as any).locals = L;
}
/** Each joint's rest matrix in its parent's (the root's in the scaled base matrix), for the scale */
function restLocals(o: LiveActor, sk: Skeleton, sc: [number, number, number]): mat4[] {
    const key = sc.join(',');
    const c = (o as any)._restLocals as { key: string; sk: Skeleton; L: mat4[] } | undefined;
    if (c && c.key === key && c.sk === sk) return c.L;
    const W = jointMatrices(sk, null, 0, mtx(), sc);
    const root = mat4.fromScaling(mat4.create(), sc), inv = mat4.create(), L: mat4[] = [];
    for (const j of sk.order) {
        const p = sk.parent[j];
        mat4.invert(inv, p >= 0 ? W[p] : root);
        L[j] = mat4.mul(mat4.create(), inv, W[j]);
    }
    (o as any)._restLocals = { key, sk, L };
    return L;
}

// ---------------------------------------------------------------- the water drops (MapObjLib.cpp)
/** getWaterID: the drop the water hit actor stands for (its unk68) */
export const waterID = (a: HitActor) => ((a as any).unk68 ?? -1) as number;
/** getWaterPlane: the plane the drop has landed on (gpModelWaterManager->unk2914) */
export function getWaterPlane(w: World, a: HitActor): BGCheckData | null { const i = waterID(a); return w.water && i >= 0 ? w.water.plane[i] : null; }
/** getWaterPos */
export function getWaterPos(w: World, a: HitActor): V3 { const i = waterID(a); return w.water && i >= 0 ? w.water.pos[i] : a.pos; }
/** getWaterSpeed */
export function getWaterSpeed(w: World, a: HitActor): V3 { const i = waterID(a); return w.water && i >= 0 ? w.water.vel[i] : new V3(); }
/** waterHitPlane: it landed on a plane moving across it, against the plane's facing */
export function waterHitPlane(w: World, a: HitActor) {
    const plane = getWaterPlane(w, a);
    if (!plane) return false;
    const v = getWaterSpeed(w, a);
    if (v.x === 0 && v.z === 0) return false;
    if (v.x * plane.n[0] > 0 || v.z * plane.n[2] > 0) return false;
    return true;
}
/** getVerticalVecToTargetXZ: the unit XZ offset to (x, z) turned 90 degrees round Y */
export function getVerticalVecToTargetXZ(o: { pos: V3 }, x: number, z: number) {
    const v = normalize(new V3(fr(x - o.pos.x), 0, fr(z - o.pos.z)));
    // rotateVecByAxisY(v, pi/2): TRotation3::setEular(0, a, 0).mult33 -- real sinf/cosf(1.5707963705062866)
    // rounded to f32, not Math.sin/cos of the 7-digit source spelling.
    const s = sinf(HALF_PI_F), c = cosf(HALF_PI_F);
    return new V3(FMA(s, v.z, fr(c * v.x)), 0, FMS(c, v.z, fr(s * v.x)));
}

/** TMapObjMessenger: a hit actor standing in for its owner (receiveMessage goes to unk68) */
export class MapObjMessenger extends HitActor {
    owner: HitActor | null = null;
    constructor(name = '地形オブジェメッセンジャー') { super(name); }
    receiveMessage(sender: HitActor, msg: number): boolean { return this.owner ? this.owner.receiveMessage(sender, msg) : false; }
}

// ---------------------------------------------------------------- Mario
/** The stage's Mario as a TMario (the port in player/) or the ghost's proxy */
const M = (w: World) => w.mario as any;
const isTMario = (m: any) => m && typeof m.mStatus === 'number';
/** SMS_CheckMarioFlag (the proxy: none of his flags are known) */
export function marioCheckFlag(w: World, flag: number): boolean { const m = M(w); return isTMario(m) ? m.checkFlag(flag) : false; }
/** SMS_GetMarioGrPlane */
export function marioGroundPlane(w: World): BGCheckData { const m = M(w); return isTMario(m) ? m.mGroundPlane : m.groundPlane; }
/** SMS_GetMarioGrLevel */
export function marioGroundLevel(w: World): number { const m = M(w); return isTMario(m) ? m.mFloorPosition.y : m.groundHeight; }
/** SMS_GetMarioSpeedY */
export function marioSpeedY(w: World): number { const m = M(w); return isTMario(m) ? m.mVel.y : m.vel.y; }
/** SMS_IsMarioTouchGround4cm */
export function marioTouchGround4cm(w: World) { return w.mario.pos.y <= marioGroundLevel(w) + 4; }
/**
 * Mario's status (TMario::mStatus). The proxy has none: it is made up from what it knows — a
 * jump (0x880: JUMPING, type jumping), a hip drop, swimming (0x22D2), else standing on the
 * ground (0x0C400201, MARIO_STATUS_WAIT: UNK200 among its flags).
 */
export function marioStatus(w: World): number {
    const m = M(w);
    if (isTMario(m)) return m.mStatus;
    if (m.hipDrop) return 0x8008A9;   // (MARIO_STATUS_HIP_DROP)
    if (m.jumping) return 0x02000880;
    if (marioSwimming(w)) return 0x22D2;
    return 0x0C400201;
}
/** SMS_IsMarioStatusTypeSwimming: proxy: below a water surface under him */
export function marioSwimming(w: World) {
    const m = M(w);
    if (isTMario(m)) return (m.mStatus & 0x2000) !== 0;
    const [h, d] = w.checkGround(m.pos.x, m.pos.y + 100, m.pos.z);
    return d.isWaterSurface() && m.pos.y < h - 20;
}
/** SMS_GetMarioThrowPower: Mario's mDeParams.mThrowPower (/Mario/Mario.prm; the proxy reads it too) */
const THROW = new WeakMap<World, number>();
export function marioThrowPower(w: World): number {
    const m = M(w);
    if (isTMario(m) && m.mDeParams) return m.mDeParams.mThrowPower;
    let v = THROW.get(w);
    if (v === undefined) { v = (readParams('/Mario/Mario.prm', w.files, { mThrowPower: ['f', 2] }) as any).mThrowPower as number; THROW.set(w, v); }
    return v;
}
/** SMS_GetMarioAngleY: his mFaceAngle.y */
export function marioAngleY(w: World): number { return (w.mario as any).faceAngle; }
/** SMS_IsMarioStatusHipDrop */
/** SMS_IsMarioStatusHipDrop: MARIO_STATUS_HIP_DROP (0x8008A9) */
export function marioHipDropping(w: World) { const m = M(w); return isTMario(m) ? m.mStatus === 0x8008A9 : !!m.hipDrop; }
/** The object Mario holds (TTakeActor::mHeldObject) */
export function marioHeld(w: World): HitActor | null { const m = M(w); return (isTMario(m) ? m.mHeldObject : m.held) || null; }
/**
 * TWaterGun: whether it emitted water this tick (getEmittedWaterCount() > 0) and its first
 * emitter's matrix (getEmitMtx(0): the nozzle's X axis is the spray's direction). The proxy's
 * FLUDD record gives the direction from its yaw and pitch.
 */
export function marioWaterGun(w: World): { emitting: boolean; mtx: Mtx } {
    const m = M(w), out = mtx();
    const wg = isTMario(m) ? m.mWaterGun : null;
    if (wg && typeof wg.getEmitMtx === 'function') {
        return { emitting: (wg.mEmittedWaterCount | 0) > 0, mtx: wg.getEmitMtx(0) };
    }
    const f = m.fludd;
    if (!f || !f.spraying) return { emitting: false, mtx: out };
    const cp = Math.cos(f.pitch);
    out[0] = fr(Math.sin(f.yaw) * cp); out[4] = fr(Math.sin(f.pitch)); out[8] = fr(Math.cos(f.yaw) * cp);
    return { emitting: true, mtx: out };
}
/** SMS_IsMarioOnYoshi (the proxy's flag, the player's onYoshi()) */
export function marioOnYoshi(w: World): boolean { const m = M(w); return typeof m.onYoshi === 'function' ? !!m.onYoshi() : !!m.onYoshi; }
/** SMS_SendMessageToMario */
export function sendToMario(w: World, from: HitActor, msg: number) { return w.mario.receiveMessage(from, msg); }

// gpCubeStream and TMapWarp's stream push: ../mapwarp.ts (no import of scene.ts there: Stage calls it)
export { streamCubes, inStreamCube, mapWarpStream } from '../mapwarp.js';
export type { StreamCube } from '../mapwarp.js';

// ---------------------------------------------------------------- TMapObjWave (gpMapObjWave)
const WAVES = new WeakMap<World, MapObjWave>();
/**
 * TMapObjWave (MoveBG/MapObjWave.cpp): the sea's waves (two sines over X and Z, moving with time)
 * and their drawing. The stage performs it in the movement list after the map group (scene.ts);
 * its drawing data (getAlpha, the texture positions, the strip grid around Mario) is kept for the viewer.
 */
export class MapObjWave extends NameRef {
    unk10 = 0; unk14 = 0; unk18 = 0; unk1C = 0; unk20 = 0; unk24 = 0; unk28 = 0;
    unk2C = 0; unk30 = 0; unk34 = 0; unk38 = 0; unk3C = 0; unk40 = 0; unk44 = 0; unk48 = fr(0.1);
    unk4C = 0; unk50 = 0; unk54 = 255; unk58 = 255; unk5C = 0; unk60 = 0;
    unk64: number; unk68: number; unk6C: number; unk70: number;
    unk74 = 0; unk78 = 0;
    /** unk94: /scene/map/map/wave.bti's presence */
    hasTex = false;
    /** sColor (0xC8, 0xC8, 0xFF), unk7C / unk84 / unk8C: the TEV colours */
    static sColor = [0xC8, 0xC8, 0xFF, 0];
    unk7C = [0xC2, 0xF2, 0xBE, 0]; unk84 = [0, 0, 0, 0x48]; unk8C = [0, 0, 0, 0x90];
    constructor(public world: World, name = '波の表現') {
        super(name);
        this.unk64 = fr(MsRandF() * 360); this.unk68 = fr(MsRandF() * 360); this.unk6C = MsRandF(); this.unk70 = MsRandF();
        WAVES.set(world, this);
        (world as any).mapObjWave = this;   // (gpMapObjWave)
    }
    load(s: Stream) {
        super.load(s);
        this.unk10 = 5200; this.unk1C = 200; this.unk14 = fr(this.unk10 / 2); this.unk18 = fr(1 / this.unk14); this.unk20 = Math.trunc(fr(this.unk10 / this.unk1C));
        this.hasTex = !!this.world.files.scene('map/map/wave.bti');
        this.unk60 = fr(0.0015); this.unk74 = fr(0.0012); this.unk78 = fr(0.0015);
        this.unk4C = 400; this.unk50 = 150; this.unk24 = fr(0.02); this.unk28 = fr(0.03);
        switch (this.world.map) {
            case 3: case 30: this.unk2C = 25; this.unk30 = 20; this.unk34 = 0; this.unk38 = 0; break;
            case 4: this.unk2C = 40; this.unk30 = 30; this.unk34 = 5; this.unk38 = 0; break;
            case 13: this.unk2C = 30; this.unk30 = 25; this.unk34 = 5; this.unk38 = 0; break;
            case 9: case 52: this.unk2C = 10; this.unk30 = 15; this.unk34 = 0; this.unk38 = 0; break;
            default: this.unk2C = 30; this.unk30 = 25; this.unk34 = 0; this.unk38 = 0; break;
        }
        this.unk3C = this.unk2C; this.unk40 = this.unk30;
    }
    /** getMoveTexPos1 */
    getMoveTexPos1(v: number) { return fr(this.unk70 + fr(v * this.unk78)); }
    /** getMoveTexPos0 */
    getMoveTexPos0(v: number) { return fr(fr(v * this.unk78) * fr(0.8)); }
    getStaticTexPos1(v: number) { return fr(v * this.unk74); }
    getStaticTexPos0(v: number) { return fr(v * this.unk74); }
    /** getWaveHeight */
    getWaveHeight(x: number, z: number) {
        if (!this.hasTex) return 0;
        // (the DOL: fmuls by the f32 1 / 6.28318, fmadds with unk24 / unk28 and unk64 / unk68, then MSL sinf)
        const a = fr(this.unk3C * mslSinf(FMA(this.unk24, fr(x * fr(1 / 6.28318)), this.unk64)));
        const b = fr(this.unk40 * mslSinf(FMA(this.unk28, fr(z * fr(1 / 6.28318)), this.unk68)));
        return fr(a + b);
    }
    /** getHeight: the ground under (x, y + 50) (checkGroundExactY); a water surface: the sea's wave height, else that surface's; else y */
    getHeight(x: number, y: number, z: number) {
        const [h, g] = this.world.col.checkGround(x, fr(fr(y + 50) - -78), z, 0);
        if (g.isWaterSurface()) return g.isSea() ? this.getWaveHeight(x, z) : h;
        return y;
    }
    /** noWave */
    noWave() { this.unk34 = 0; this.unk38 = 0; this.unk2C = 0; this.unk30 = 0; this.unk3C = 0; this.unk40 = 0; }
    /** getAlpha (s32: the f32 result truncated) */
    getAlpha(zo: number, xo: number) {
        const az = Math.abs(zo), ax = Math.abs(xo);
        if (ax > az) return Math.trunc(fr(this.unk54 * fr(1 - fr(this.unk18 * ax))));
        return Math.trunc(fr(this.unk54 * fr(1 - fr(this.unk18 * az))));
    }
    /**
     * draw's geometry: the strips around Mario, as vertices [x, y, z, alpha, s0, t0, s1, t1]
     * (two per column: z0 then z1), one Float32Array per strip. For the viewer.
     */
    private _strips: Float32Array[] = [];
    private _sinX = new Float32Array(0);
    private _sinZ = new Float32Array(0);
    drawStrips(): Float32Array[] {
        const mp = this.world.mario.pos, step = this.unk1C, half = this.unk14;
        const lim = fr(half - step), invTau = fr(1 / 6.28318);
        let n = 0;
        for (let o = -half; o <= lim; o = fr(o + step)) n++;
        if (!n) return [];
        if (this._sinX.length < n) this._sinX = new Float32Array(n);
        if (this._sinZ.length < n + 1) this._sinZ = new Float32Array(n + 1);
        const sx = this._sinX, sz = this._sinZ;
        for (let i = 0, xo = -half; i < n; i++, xo = fr(xo + step)) sx[i] = fr(this.unk3C * mslSinf(FMA(this.unk24, fr(fr(xo + mp.x) * invTau), this.unk64)));
        for (let j = 0, zo = -half; j <= n; j++, zo = fr(zo + step)) sz[j] = fr(this.unk40 * mslSinf(FMA(this.unk28, fr(fr(zo + mp.z) * invTau), this.unk68)));
        const out = this._strips;
        if (out.length !== n) { out.length = n; for (let j = 0; j < n; j++) out[j] = new Float32Array(n * 16); }
        for (let j = 0, zo = -half; j < n; j++, zo = fr(zo + step)) {
            const zo1 = fr(zo + step), z0 = fr(zo + mp.z), z1 = fr(z0 + step);
            const t0s = this.getStaticTexPos1(z0), t1s = this.getStaticTexPos1(z1);
            const t0m = this.getMoveTexPos1(z0), t1m = this.getMoveTexPos1(z1);
            const hz0 = sz[j], hz1 = sz[j + 1];
            let v = out[j]; if (v.length !== n * 16) v = out[j] = new Float32Array(n * 16);
            for (let i = 0, xo = -half, p = 0; i < n; i++, xo = fr(xo + step)) {
                const x = fr(xo + mp.x), s0 = fr(this.getStaticTexPos0(x) + this.unk6C), sm = this.getMoveTexPos0(x);
                const hx = sx[i];
                v[p++] = x; v[p++] = fr(hx + hz0); v[p++] = z0; v[p++] = this.getAlpha(zo, xo); v[p++] = s0; v[p++] = t0s; v[p++] = sm; v[p++] = t0m;
                v[p++] = x; v[p++] = fr(hx + hz1); v[p++] = z1; v[p++] = this.getAlpha(zo1, xo); v[p++] = s0; v[p++] = t1s; v[p++] = sm; v[p++] = t1m;
            }
        }
        return out;
    }
    /** updateHeightAndAlpha (Ricco and Gelato): the waves calm and fade as the sea under Mario gets shallow */
    updateHeightAndAlpha() {
        const w = this.world, mp = w.mario.pos;
        const [, g] = w.checkGround(mp.x, mp.y, mp.z);
        let [, g2] = w.col.checkGround(mp.x, fr(10 - -78), mp.z, 0);   // (checkGroundExactY(x, 10, z))
        if (marioCheckFlag(w, 0x10000) || g2.isWaterSurface() || g.isWaterSurface()) {
            const r = w.checkGroundIgnoreWaterSurface(mp.x, 0, mp.z); const height = r[0]; g2 = r[1];
            const h2 = fr(this.unk4C + height);
            if (h2 < 0 || g2.isUnk700()) { this.unk3C = this.unk2C; this.unk40 = this.unk30; }
            else {
                const ratio = fr(1 - fr(h2 / this.unk4C));
                this.unk3C = FMA(ratio, fr(this.unk2C - this.unk34), this.unk34);
                this.unk40 = FMA(ratio, fr(this.unk30 - this.unk38), this.unk38);
            }
            const h3 = fr(this.unk50 + height);
            if (h3 < 0 || g2.isUnk700()) this.unk54 = this.unk58;
            else this.unk54 = FMA(fr(1 - fr(h3 / this.unk50)), fr(this.unk58 - this.unk5C), this.unk5C);
        } else { this.unk3C = this.unk34; this.unk40 = this.unk38; this.unk54 = this.unk5C; }
        if (w.map === 4 && -4950 < mp.x && -4340 > mp.x && 7660 < mp.z && 8040 > mp.z) {
            this.unk3C = this.unk34; this.unk40 = this.unk38; this.unk54 = this.unk5C;
        }
        const cube = inStreamCubeL(w, mp);
        if (cube) { if (this.unk44 < cube.unk3C) this.unk44 = fr(this.unk44 + this.unk48); }
        else if (this.unk44 > 0) this.unk44 = fr(this.unk44 - this.unk48);
        else this.unk44 = 0;
        if (this.unk44 > 0) { this.unk3C = fr(this.unk2C + this.unk44); this.unk40 = fr(this.unk30 + this.unk44); }
    }
    /** updateTime */
    updateTime() {
        const T = fr(6.28318);
        this.unk64 = fr(this.unk64 + this.unk24); if (this.unk64 > T) this.unk64 = fr(this.unk64 - T);
        this.unk68 = fr(this.unk68 + this.unk28); if (this.unk68 > T) this.unk68 = fr(this.unk68 - T);
        this.unk6C = fr(this.unk6C + this.unk60); if (this.unk6C > 1) this.unk6C = fr(this.unk6C - 1);
        this.unk70 = fr(this.unk70 + this.unk60); if (this.unk70 > 1) this.unk70 = fr(this.unk70 - 1);
    }
    /** movement */
    movement() { this.updateTime(); if (this.world.map === 4 || this.world.map === 6) this.updateHeightAndAlpha(); }
    perform(cue: number) { if (this.hasTex && (cue & CUE_MOVE)) this.movement(); }
}
export function mapObjWave(w: World): MapObjWave | null { return WAVES.get(w) || null; }
register('MapObjWave', (w, n) => new MapObjWave(w, n));

/** TMapObjLibWave: a floating thing's bobbing (pushed down when stood on, rising back) */
export class MapObjLibWave {
    unk0: number; unk8 = 0;
    static mWaveSpeed = fr(0.7);
    constructor(public w: World, public unk4: number, public unkC: number, public unk10: number, public unk14: number) {
        // rand() * (1 / (RAND_MAX + 1)) * 360
        this.unk0 = fr(fr(MsRandF() * 360));
    }
    push() { this.unk8 = fr(this.unk8 + this.unk10); if (this.unk8 > this.unkC) this.unk8 = this.unkC; }
    getCurrentHeight(x: number, z: number) { const wv = mapObjWave(this.w); return fr((wv ? wv.getWaveHeight(x, z) : 0) - this.unk8); }
    movement() {
        if (this.unk8 > 0) { this.unk8 = fr(this.unk8 - this.unk14); if (this.unk8 < 0) this.unk8 = 0; }
        this.unk0 = fr(this.unk0 + MapObjLibWave.mWaveSpeed);
        if (this.unk0 > 360) this.unk0 = fr(this.unk0 - 360);
    }
}
