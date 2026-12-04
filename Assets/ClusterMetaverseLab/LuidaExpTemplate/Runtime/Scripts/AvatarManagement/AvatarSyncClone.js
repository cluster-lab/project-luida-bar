// ===== LUIDA Avatar Sync Clone =====
// Attached to each spawned avatar wrapper item.
// Reads BONE_MAP and BONE_PARENT from the prepended per-avatar BoneMap header.
// Syncs the assigned player's humanoid pose to this item's sub-nodes every frame.

// Per-device references. onStart runs only once, on the device that owned the
// wrapper when it was created. After an owner change or a script reload, this
// script is evaluated again without onStart, so anything cached only in onStart
// is lost there (the avatar then keeps its last pose, often upright, while the
// root still follows the player). These are therefore resolved in onUpdate.
let boneNodes = [];
let hipsNode = null;
let headNode = null;
let localRefsReady = false;      // set by ensureLocalRefs on this device
let startedOnThisDevice = false; // true only on the device where onStart ran

const OWNER_RETRY_INTERVAL = 2.0; // seconds between requestOwner retries
// $.getOwner is a beta API. If it is unavailable (world uploaded without beta
// features), the owner check is skipped and only the refs fix applies.
let ownerApiAvailable = true;
let lastLoggedOwnerId; // undefined until the first check on this device

// Rest transform of the hips' parent node relative to the item root, baked by
// VrmWrapperBuilder. Older bone-map headers don't define these — fall back to
// identity/zero (VRM0-normalized behavior).
const HIPS_PARENT_REST_ROT = typeof AVATAR_HIPS_PARENT_REST_ROT !== "undefined"
  ? AVATAR_HIPS_PARENT_REST_ROT : new Quaternion(0, 0, 0, 1);
const HIPS_PARENT_REST_POS = typeof AVATAR_HIPS_PARENT_REST_POS !== "undefined"
  ? AVATAR_HIPS_PARENT_REST_POS : new Vector3(0, 0, 0);

function ensureLocalRefs() {
  if (localRefsReady) return;
  localRefsReady = true;

  // Cache bone sub-node references using the baked-in BONE_MAP.
  // rest/restParent are the avatar's rest-pose rotations baked by
  // VrmWrapperBuilder; older bone maps lack them, so default to identity
  // (VRM0-normalized behavior).
  const identityRot = new Quaternion(0, 0, 0, 1);
  boneNodes = [];
  hipsNode = null;
  headNode = null;
  for (let i = 0; i < BONE_MAP.length; i++) {
    const entry = BONE_MAP[i];
    const node = $.subNode(entry.name);
    if (!node) continue;
    const parentBone = BONE_PARENT[entry.bone] !== undefined ? BONE_PARENT[entry.bone] : null;
    boneNodes.push({
      bone: entry.bone,
      node: node,
      parentBone: parentBone,
      rest: entry.rest !== undefined ? entry.rest : identityRot,
      restParent: entry.restParent !== undefined ? entry.restParent : identityRot,
    });
    if (entry.bone === HumanoidBone.Hips) hipsNode = node;
    if (entry.bone === HumanoidBone.Head) headNode = node;
  }

  if (!startedOnThisDevice) {
    $.log("[AvatarSyncClone] Script loaded without onStart (owner change or reload); bones re-resolved: " + boneNodes.length);
  }
}

// Keep the wrapper owned by its player. requestOwner can fail, and the owner
// can move later; the pose is read with the least delay on the player's own
// device, so ask again.
function keepOwnedBy(player, deltaTime) {
  if (!ownerApiAvailable) return;
  let owner;
  try {
    owner = $.getOwner();
  } catch (e) {
    ownerApiAvailable = false;
    return;
  }

  const ownerId = owner ? owner.id : null;
  if (ownerId !== lastLoggedOwnerId) {
    if (lastLoggedOwnerId !== undefined) {
      $.log("[AvatarSyncClone] Owner changed to " + (owner ? owner.userDisplayName : "none") +
            " (player: " + player.userDisplayName + ")");
    }
    lastLoggedOwnerId = ownerId;
  }

  if (ownerId === player.id) {
    if ($.state.ownerRetryTimer) $.state.ownerRetryTimer = 0;
    return;
  }
  const retryTimer = ($.state.ownerRetryTimer || 0) + deltaTime;
  if (retryTimer < OWNER_RETRY_INTERVAL) {
    $.state.ownerRetryTimer = retryTimer;
    return;
  }
  $.state.ownerRetryTimer = 0;
  try {
    $.requestOwner(player);
  } catch (e) {
    $.log("[AvatarSyncClone] requestOwner failed: " + e);
  }
}

$.onStart(() => {
  startedOnThisDevice = true;

  $.state.player = null;
  $.state.needsScale = false;
  $.state.scaled = false;
  $.state.poseWaitTime = 0;
  $.state.warnedNoPose = false;
  $.state.ownerRetryTimer = 0;
});

// --- Receive messages from AvatarManager ---
$.onReceive((messageType, arg, sender) => {
  if (messageType === "assignPlayer") {
    $.state.player = arg.player;
    $.requestOwner(arg.player);
  }

  if (messageType === "unassign") {
    $.state.player = null;
    $.destroy();
  }

  if (messageType === "unassignIfPlayer") {
    if ($.state.player && $.state.player.id === arg) {
      $.state.player = null;
      $.destroy();
    }
  }
});

// --- Quaternion math helpers ---
function rotateVector(q, x, y, z) {
  const qx = q.x, qy = q.y, qz = q.z, qw = q.w;
  const tx = 2 * (qy * z - qz * y);
  const ty = 2 * (qz * x - qx * z);
  const tz = 2 * (qx * y - qy * x);
  return new Vector3(
    x + qw * tx + (qy * tz - qz * ty),
    y + qw * ty + (qz * tx - qx * tz),
    z + qw * tz + (qx * ty - qy * tx)
  );
}

function multiplyQuaternions(q1, q2) {
  return new Quaternion(
    q1.w * q2.x + q1.x * q2.w + q1.y * q2.z - q1.z * q2.y,
    q1.w * q2.y - q1.x * q2.z + q1.y * q2.w + q1.z * q2.x,
    q1.w * q2.z + q1.x * q2.y - q1.y * q2.x + q1.z * q2.w,
    q1.w * q2.w - q1.x * q2.x - q1.y * q2.y - q1.z * q2.z
  );
}

// --- Per-frame sync ---
$.onUpdate((deltaTime) => {
  ensureLocalRefs();

  const player = $.state.player;
  if (!player || !player.exists()) return;

  keepOwnedBy(player, deltaTime);

  // Diagnostic: if pose data is still null 3s after the wrapper got its player,
  // log once. Helps surface the rare "AvatarManager timed out and spawned the
  // wrapper anyway, but pose data never arrived" case to the experimenter.
  // Behavior unchanged — the existing `if (!boneRot) continue;` skip handles
  // the actual sync.
  const hipsRotProbe = player.getHumanoidBoneRotation(HumanoidBone.Hips);
  if (!hipsRotProbe) {
    $.state.poseWaitTime += deltaTime;
    if (!$.state.warnedNoPose && $.state.poseWaitTime > 3) {
      $.log("[AvatarSyncClone] Player pose still null after 3s — avatar may stay in T-pose");
      $.state.warnedNoPose = true;
    }
  } else if ($.state.warnedNoPose) {
    $.log("[AvatarSyncClone] Pose data now available; sync resuming");
    $.state.warnedNoPose = false;
  }

  // Sync root position and rotation from player
  const pos = player.getPosition();
  const rot = player.getRotation();
  if (pos) $.setPosition(pos);
  if (rot) $.setRotation(rot);

  // Sync Hips position (local space relative to root) — before scaling so offset affects head height
  if (hipsNode && pos && rot) {
    const hipsWorldPos = player.getHumanoidBonePosition(HumanoidBone.Hips);
    if (hipsWorldPos) {
      const dx = hipsWorldPos.x - pos.x;
      const dy = hipsWorldPos.y - pos.y;
      const dz = hipsWorldPos.z - pos.z;
      const invRot = new Quaternion(-rot.x, -rot.y, -rot.z, rot.w);
      const hipsLocalPos = rotateVector(invRot, dx, dy, dz);

      const finalX = hipsLocalPos.x;
      const finalZ = hipsLocalPos.z;

      // Sync hips Y when enabled, otherwise use the baked offset
      const finalY = AVATAR_SYNC_HIPS_Y ? hipsLocalPos.y : AVATAR_HIPS_Y_OFFSET;

      // Convert the item-root-local target into the hips parent's local frame
      // (identity/zero for normalized skeletons, so this is then a no-op).
      const invParentRest = new Quaternion(
        -HIPS_PARENT_REST_ROT.x, -HIPS_PARENT_REST_ROT.y, -HIPS_PARENT_REST_ROT.z, HIPS_PARENT_REST_ROT.w);
      const hipsPos = rotateVector(invParentRest,
        finalX - HIPS_PARENT_REST_POS.x,
        finalY - HIPS_PARENT_REST_POS.y,
        finalZ - HIPS_PARENT_REST_POS.z);

      hipsNode.setPosition(hipsPos);
    }
  }

  // --- Scaling: compare head heights after hips offset is applied ---
  // Frame 1: sync pose + hips, flag needsScale. Frame 2: compare head heights, apply scale.
  if (!$.state.scaled) {
    if ($.state.needsScale && headNode) {
      const playerHeadPos = player.getHumanoidBonePosition(HumanoidBone.Head);
      const avatarHeadPos = headNode.getGlobalPosition();
      if (playerHeadPos && avatarHeadPos && pos) {
        const playerHeadH = playerHeadPos.y - pos.y;
        const avatarHeadH = avatarHeadPos.y - pos.y;
        if (avatarHeadH > 0.01 && playerHeadH > 0.01) {
          const s = playerHeadH / avatarHeadH;
          const transform = $.getUnityComponent("Transform");
          transform.unityProp.localScale = new Vector3(s, s, s);
          $.state.scaled = true;
        }
      }
    } else {
      $.state.needsScale = true;
    }
  }

  // Sync all bone rotations (world -> local via inverse parent)
  const worldRots = {};
  for (let i = 0; i < boneNodes.length; i++) {
    const entry = boneNodes[i];
    const boneRot = player.getHumanoidBoneRotation(entry.bone);
    if (!boneRot) continue;
    worldRots[entry.bone] = boneRot;

    if (!entry.node) continue;

    // Determine parent world rotation (player space)
    let parentWorldRot;
    if (entry.parentBone === null) {
      parentWorldRot = rot;
    } else {
      parentWorldRot = worldRots[entry.parentBone];
      if (!parentWorldRot) parentWorldRot = rot;
    }

    // Retarget onto this avatar's rest pose:
    //   desired world = playerBoneRot * rest
    //   parent world  = playerParentRot * restParent
    //   localRot      = inverse(parent world) * desired world
    // For normalized skeletons rest/restParent are identity and this reduces
    // to the plain world -> local conversion.
    const desiredWorld = multiplyQuaternions(boneRot, entry.rest);
    const parentWorld = multiplyQuaternions(parentWorldRot, entry.restParent);
    const invParent = new Quaternion(-parentWorld.x, -parentWorld.y, -parentWorld.z, parentWorld.w);
    const localBoneRot = multiplyQuaternions(invParent, desiredWorld);

    entry.node.setRotation(localBoneRot);
  }
});
