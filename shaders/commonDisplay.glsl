#define PI 3.1415926535897932384626433832795
#define rad2deg 57.2958
#define deg2rad 0.0174533

const float GAMMA = 2.0;
const vec3 ONE_OVER_GAMMA = vec3(1. / GAMMA);

vec4 tempToColor(float tempK, sampler2D colorScalesTex)
{
  float t = map_range(KtoC(tempK), 0.0, 1.0, 71.0, 72.0);
  t /= float(textureSize(colorScalesTex, 0).y); // 131.
  return texture(colorScalesTex, vec2(0., t));
}

// functions for display shaders
void drawCursor(vec4 cursor, vec3 view)            // OFF: cursor.w < 1       Normal round: cursor.w 1 to 2         WHOLE WIDTH: cursor.w >= 2
{
  if (cursor.w >= 1.) {                            // draw cursor enabled
    float distFromMouseF;
    if (cursor.w >= 2.) {                          // whole width brush
      distFromMouseF = abs(cursor.y - texCoord.y); // whole width bar
    } else {
      vec2 vecFromMouse = cursor.xy - texCoord;
      vecFromMouse.x *= texelSize.y / texelSize.x; // aspect ratio correction to make it a circle
      distFromMouseF = length(vecFromMouse);
    }

    // float distance

    if (abs(distFromMouseF - cursor[2] * texelSize.y) < 0.000005 * resolution.x / view[2]) { // draw brush
      fragmentColor = vec4(0.5, 0.5, 0.5, 1.0);                                              // gray line
    }
  }
}

// Derived from etale_cohomology on shadertoy: https://www.shadertoy.com/view/4tXyDn
float m_stretch(float point, float stretch) { return (sign(point) * stretch - point) * (sign(abs(point) - stretch) + 1.); }

float sdf_arrow(vec2 uv, float len, float angle, float head_height, float stem_width)
{
  uv = vec2(cos(angle) * uv.x + sin(angle) * uv.y, -sin(angle) * uv.x + cos(angle) * uv.y);

  len -= head_height; // Make sure the norm INCLUDES the arrow head
  uv.x -= len;        // Place the arrow's origin at the stem's base!

  uv.y = abs(uv.y);
  float head = max(dot(uv, vec2(1., 1.)) - head_height, -uv.x);

  uv.x = m_stretch(2. * uv.x + len, len);
  uv.y = m_stretch(2. * uv.y, stem_width);
  float stem = length(uv);

  return min(head, stem); // Join head and stem!
}

/*
void drawDirLines(vec2 vel)
{
  vec2 localcoord = vec2(-1.0, 0.0);
  float centerDist = length(localcoord); // distance from center of cell
  float velMag = length(vel);

  float relAngle = acos(dot(vel, localcoord) / (velMag * centerDist)); // angle between velocity and line from center of cell to this pixel

  float velMagSqrt = sqrt(velMag);

  float sizeMult = 3.952 / velMagSqrt;

  if (mod(relAngle, 0.50) < 0.01)
    fragmentColor = vec4(vec3(0), 1.);
}
*/

void drawIsoBars(float press)
{
  if (abs(mod(press, 0.001)) < 0.0001)
    fragmentColor = vec4(vec3(0), 1.);
}

// Arrow shape. localcoord: position inside the arrow's square, range -0.5..0.5
float vectorField(vec2 vel, vec2 localcoord, float intensity)
{
#define sizeMult 2.00
  float velMag = min(length(vel), 0.10); // limit to prevent arrows becoming too large
  vec2 limvel = normalize(vel) * velMag;

  localcoord += limvel * 2.0; // keep the arrow centered
  localcoord /= sqrt(velMag) * sizeMult;

  float arrow = sdf_arrow(localcoord, 1.0, atan(vel.y, vel.x), 0.2, 0.1);
  return smoothstep(0.1, 0.0, arrow) * intensity;
}

#define ARROW_SAMPLES 4 // max samples per axis when averaging a block

// Strided average over a block of cells, skipping wall cells
vec2 blockVelocity(sampler2D velTex, isampler2D wallTex, vec2 origin, float cells, bool sampleWater)
{
  vec2 res = vec2(textureSize(velTex, 0));
  int n = int(min(cells, float(ARROW_SAMPLES)));
  float stepSize = cells / float(n);

  vec2 sum = vec2(0.);
  float count = 0.;
  for (int y = 0; y < ARROW_SAMPLES; y++) {
    if (y >= n)
      break;
    for (int x = 0; x < ARROW_SAMPLES; x++) {
      if (x >= n)
        break;
      vec2 pos = origin + (vec2(x, y) + 0.5) * stepSize;
      ivec2 p = ivec2(mod(pos.x, res.x), clamp(pos.y, 0., res.y - 1.)); // wrap x, clamp y

      ivec4 wallSample = texelFetch(wallTex, p, 0);

      if ((!sampleWater && wallSample[DISTANCE] != 0) || sampleWater && wallSample[TYPE] == WALLTYPE_WATER && wallSample[DISTANCE] == 0) {
        sum += texelFetch(velTex, p, 0).xy;
        count++;
      }
    }
  }
  if (count <= 0.)
    return vec2(0.);

  vec2 vel = sum / count;

  return sampleWater ? vel * 10. : vel;
}

float getVectorField(sampler2D velTex, isampler2D wallTex, float cells, float intensity, bool sampleWater)
{
  if (intensity == 0.)
    return 0.0; // uniform branch, skips all the fetches
  vec2 block = floor(fragCoord / cells);
  vec2 local = fract(fragCoord / cells) - 0.5;
  vec2 vel = blockVelocity(velTex, wallTex, block * cells, cells, sampleWater);

  float arrow = vectorField(vel, local, intensity);
  return arrow;
}
float getVectorField(sampler2D velTex, isampler2D wallTex, float cells, float intensity) { return getVectorField(velTex, wallTex, cells, intensity, false); }

void drawVectorField(sampler2D velTex, isampler2D wallTex, float cells, float intensity, bool sampleWater)
{
  float arrow = getVectorField(velTex, wallTex, cells, intensity, sampleWater);
  fragmentColor.xyz -= vec3(arrow);
  fragmentColor.w += arrow;
}

void drawVectorField(sampler2D velTex, isampler2D wallTex, float cells, float intensity) { drawVectorField(velTex, wallTex, cells, intensity, false); }

// prevents sampling from wall cell unless nearest is wall cell
// fixes visual quirks such as fog near walls
vec4 bilerpWallVis(sampler2D tex, isampler2D wallTex, vec2 pos)
{
  // return texture(tex, pos / resolution); // direct sample for debugging

  vec2 st = pos - vec2(0.5); // calc pixel coordinats

  vec2 ipos = vec2(floor(st));
  vec2 fpos = fract(st);

  vec4 a = texture(tex, (ipos + vec2(0.5, 0.5)) / resolution);
  vec4 b = texture(tex, (ipos + vec2(1.5, 0.5)) / resolution);
  vec4 c = texture(tex, (ipos + vec2(0.5, 1.5)) / resolution);
  vec4 d = texture(tex, (ipos + vec2(1.5, 1.5)) / resolution);

  ivec4 wa = texture(wallTex, (ipos + vec2(0.5, 0.5)) / resolution);
  ivec4 wb = texture(wallTex, (ipos + vec2(1.5, 0.5)) / resolution);
  ivec4 wc = texture(wallTex, (ipos + vec2(0.5, 1.5)) / resolution);
  ivec4 wd = texture(wallTex, (ipos + vec2(1.5, 1.5)) / resolution);

  float mixAB = fpos.x;
  float mixCD = fpos.x;
  float mixAB_CD = fpos.y;

  bool isWall = false;

  // find nearest cell and check if it's wall
  if (mixAB_CD < 0.5) {
    if (mixAB < 0.5) { // A
      if (wa[1] == 0) {
        mixAB_CD = 0.;
        mixAB = 0.;
        isWall = true;
      }
    } else { // B
      if (wb[1] == 0) {
        mixAB_CD = 0.;
        mixAB = 1.;
        isWall = true;
      }
    }
  } else {
    if (mixCD < 0.5) { // C
      if (wc[1] == 0) {
        mixAB_CD = 1.;
        mixCD = 0.;
        isWall = true;
      }
    } else { // D
      if (wd[1] == 0) {
        mixAB_CD = 1.;
        mixCD = 1.;
        isWall = true;
      }
    }
  }

  if (!isWall) { // prevent mixing from wall
    if (wa[1] == 0)
      mixAB = 1.;
    else if (wb[1] == 0)
      mixAB = 0.;

    if (wc[1] == 0)
      mixCD = 1.;
    else if (wd[1] == 0)
      mixCD = 0.;

    if (wa[1] == 0 && wb[1] == 0)
      mixAB_CD = 1.;
    else if (wc[1] == 0 && wd[1] == 0)
      mixAB_CD = 0.;
  }

  return mix(mix(a, b, mixAB), mix(c, d, mixCD), mixAB_CD);
}
