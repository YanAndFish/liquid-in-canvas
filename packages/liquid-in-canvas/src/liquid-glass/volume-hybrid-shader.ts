import { wgslFloat } from '../gpu'
import { FIELD_TARGETS } from './volume-field-shader'
import { profileField, profileOptics } from './volume-profile-shader'
import { bodyDominance, clipCoverageFrom, each, fieldShadeOptics, fuseOutlines, raymarchOptics, REFLECTION_VARIANCE, VOLUME_TEXTURES, volumeCommon } from './volume-shader'

export const HYBRID_REACH_SCALE = 1.1
export const HYBRID_REACH_PAD = 2
export const HYBRID_CLIP_PAD = 6

export function hybridLateral(reach: number, halfDepth: number): number {
  return reach * halfDepth * HYBRID_REACH_SCALE + HYBRID_REACH_PAD
}

export function hybridScan(count: number): string {
  return /* wgsl */`${each(count, i => `  let d${i} = glass_outline(xy, u.members[${i}]);
  let c${i} = glass_clip(xy, u.members[${i}].clip);`)}
  var owner = 0;
  var nearest = max(d0, c0);
  var second = 1000000.0;
  var owner_d = d0;
  var owner_c = c0;
${each(count, i => `  {
    let apart = max(d${i}, c${i});
    if (apart < nearest) {
      second = nearest;
      nearest = apart;
      owner = ${i};
      owner_d = d${i};
      owner_c = c${i};
    } else {
      second = min(second, apart);
    }
  }`, 1)}
  let m = u.members[owner];
  let owner_bevel = member_bevel(m);
  let on_slab = owner_d + owner_bevel < -0.5 && owner_c < -1.0 && second >= u.params.w;`
}

export function hybridBodyOutline(count: number): string {
  return /* wgsl */`    var b: Body;
    var distance: f32;
    var clips = array<f32, ${count}>(${each(count, i => `c${i}`).split('\n').join(', ')});
${fuseOutlines(count, `    b.clip = max(clips[index], -m.depth.x - 1.0);`, `    b.clip = mix(max(clips[index], -m.depth.x - 1.0), b.clip, h);`)}
    b.planar = distance;`
}

export function hybridTier(): string {
  return /* wgsl */`        let contour = glass_contour(xy, m);
        var field: Field;
        field.distance = contour.x;
        field.gradient = contour.yz;
        field.optics = m.appearance;
        field.colored = m.color;
        field.lens = glass_lens(xy, m);
        field.half_depth = m.depth.x;
        field.elevation = m.depth.y;
        field.bevel = owner_bevel;
        field.row = m.extra.x;
        field.ior = m.refraction.x;
        field.tone = m.extra.yz;
        field.stretch = 1.0;
        field.top_slope = vec2f(0.0);
        field.bottom_slope = vec2f(0.0);
        field.shape = m.profile.yz;
        let lateral = lut_at(field, 3.0).x * m.depth.x * ${wgslFloat(HYBRID_REACH_SCALE)} + ${wgslFloat(HYBRID_REACH_PAD)};
        let alone = second >= u.params.w + lateral && owner_c <= -(lateral + m.depth.x) && !glass_corner(xy, m, lateral);`
}

function traceTier(cached: boolean): string {
  if (!cached)
    return /* wgsl */`          shaded = glass_trace_body(xy, screen_uv, b);`
  return /* wgsl */`          let texel = vec2i(floor(in.position.xy * u.field.z - u.field.xy));
          var stored = vec4f(0.0, 0.0, 0.0, -1.0);
          if (all(texel >= vec2i(0)) && all(texel < vec2i(textureDimensions(field2)))) {
            stored = textureLoad(field2, texel, 0);
          }
          if (stored.w >= 0.0) {
            let first = textureLoad(field0, texel, 0);
            let rest = textureLoad(field1, texel, 0);
            var paths: Paths;
            paths.height = stored.w;
            let green = xy + first.xy;
            paths.normal = vec3f(first.zw, sqrt(max(1.0 - dot(first.zw, first.zw), 0.0)));
            paths.red = vec3f(green + rest.xy, stored.x);
            paths.green = vec3f(green, stored.y);
            paths.blue = vec3f(green + rest.zw, stored.z);
            shaded = glass_shade(screen_uv, glass_material(vec3f(xy, stored.w)), paths);
          } else if (stored.w < -0.75) {
            shaded = glass_lookup(glass_field(xy), xy, screen_uv);
          }
          if (u.field.w < 1.0) {
            let approximate = glass_lookup(glass_field(xy), xy, screen_uv);
            if (approximate.a >= 0.0 && shaded.a >= 0.0) {
              shaded = mix(approximate, shaded, u.field.w);
            } else if (approximate.a >= 0.0) {
              shaded = vec4f(approximate.rgb, approximate.a * (1.0 - u.field.w));
            } else if (shaded.a >= 0.0) {
              shaded.a *= u.field.w;
            }
          }`
}

export function createHybridVolumeShader(count: number, cached = false): string {
  const optics = cached
    ? fieldShadeOptics(count)
    : raymarchOptics(count)
  const fields = cached
    ? /* wgsl */`${each(FIELD_TARGETS, i => `@group(1) @binding(${VOLUME_TEXTURES + 1 + i}) var field${i}: texture_2d<f32>;`)}
${profileField(count)}`
    : ''
  return /* wgsl */`${volumeCommon(count)}${optics}${profileOptics()}${fields}
@fragment
fn volume(in: VertexOutput) -> @location(0) vec4f {
  let viewport = u.screen.zw;
  let screen_uv = in.position.xy / u.screen.xy;
  let xy = screen_uv * viewport;
${hybridScan(count)}
  var result = vec4f(0.0);
  var has_glass = false;
  var outline = 1.0;
  if (on_slab) {
    var coverage = 1.0;
    if (m.profile.y * m.profile.w < 1.0) {
      var sb: Body;
      sb.planar = owner_d;
      sb.clip = max(owner_c, -m.depth.x - 1.0);
      sb.middle = m.depth.y + m.depth.x;
      sb.half_depth = m.depth.x;
      sb.bevel = vec2f(min(m.profile.x, min(m.box.z, m.box.w)), m.profile.y);
      sb.shape = m.profile.zw;
      coverage = 1.0 - smoothstep(-0.7, 0.3, max(glass_section(sb.planar, 0.0, sb), sb.clip));
    }
    let here = clamp(screen_uv, u.valid.xy, u.valid.zw);
    let color = m.color.rgb / max(m.appearance.z, 0.0001);
    var reflected: vec3f;
    if (u.shadow.z > 0.5) {
      let through = clamp(screen_uv + glass_lens(xy, m) / viewport, u.valid.xy, u.valid.zw);
      let transmitted = glass_tone(sample_blur(through, m.appearance.x), m.extra.yz);
      reflected = mix(transmitted, color, m.appearance.z);
    } else {
      var raw_transmitted: vec3f;
      var environment: vec3f;
      if (m.depth.w <= 0.0) {
        let pair = sample_blur_pair(here, m.appearance.x, m.appearance.x + ${wgslFloat(REFLECTION_VARIANCE)});
        raw_transmitted = pair.a;
        environment = pair.b;
      } else {
        let through = clamp(screen_uv + glass_lens(xy, m) / viewport, u.valid.xy, u.valid.zw);
        raw_transmitted = sample_blur(through, m.appearance.x);
        environment = sample_blur(here, m.appearance.x + ${wgslFloat(REFLECTION_VARIANCE)});
      }
      let transmitted = glass_tone(raw_transmitted, m.extra.yz);
      reflected = mix(mix(transmitted, color, m.appearance.z), environment, clamp(m.appearance.w * 0.034, 0.0, 1.0));
    }
    result = vec4f(reflected, m.color.a * coverage);
    has_glass = true;
  } else {
${hybridBodyOutline(count)}
    outline = max(b.planar, b.clip);
    if (b.planar < 0.02 && b.clip < 0.02) {
${bodyDominance(count)}
      outline = max(glass_section(b.planar, 0.0, b), b.clip);
      if (outline < 0.02) {
        let coverage = 1.0 - smoothstep(-0.7, 0.3, outline);
${hybridTier()}
        var shaded = vec4f(0.0, 0.0, 0.0, -1.0);
        if (alone) {
          shaded = glass_lookup(field, xy, screen_uv);
        } else {
${traceTier(cached)}
        }
        if (shaded.a >= 0.0) {
          result = vec4f(shaded.rgb, shaded.a * coverage);
          has_glass = true;
        }
      }
    }
  }
  if (!has_glass) {
    let distance = glass_shadow_distance(xy - vec2f(0.0, 4.0));
    var shadow_alpha = exp(max(distance, 0.0) / max(u.shadow.y, 1.0) * -4.0) * u.shadow.x;
    if (outline > 0.0 && shadow_alpha > 0.002) {
      if (u.shadow.z > 0.5) {
        shadow_alpha *= 0.7;
      } else {
        shadow_alpha *= shadow_strength(screen_uv, u.members[0].appearance.x);
      }
    }
    result = vec4f(0.0, 0.0, 0.0, shadow_alpha);
  }
${clipCoverageFrom(count)}
  return vec4f(result.rgb, result.a * clip_coverage);
}
`
}
