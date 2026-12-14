#version 300 es
precision highp float;
precision highp sampler2D;
precision highp isampler2D;

in vec2 texCoord;
in vec2 fragCoord;

uniform vec2 resolution;
uniform vec2 texelSize;

uniform sampler2D baseTex;
uniform sampler2D anyTex; // can be any RGBW32F texture
uniform isampler2D wallTex;

uniform int quantityIndex; // wich quantity to display
uniform float dispMultiplier;

uniform float displayVectorField;
uniform float cellsPerArrow;

uniform vec3 view;   // Xpos  Ypos    Zoom
uniform vec4 cursor; // xpos   Ypos  Size   type

out vec4 fragmentColor;

#include "common.glsl"
#include "commonDisplay.glsl"

void main()
{
  vec4 cell = texture(anyTex, texCoord);
  ivec2 wall = texture(wallTex, texCoord).xy;

  float val = cell[quantityIndex] * dispMultiplier;

  if (wall[DISTANCE] == 0) { // is wall
    switch (wall[TYPE]) {
    // case :
    //   fragmentColor = vec4(0, 0, 0, 1);
    //   break;
    case WALLTYPE_LAND: // land wall
      fragmentColor = vec4(vec3(0.10), 1.0);
      break;
    case WALLTYPE_WATER: // water wall
      fragmentColor = vec4(0, 0.5, 1., 1);
      break;
    case WALLTYPE_FIRE: // Fire wall
      fragmentColor = vec4(1.0, 0.5, 0.0, 1);
      break;
    }
  } else {
    if (val > 0.0) {
      fragmentColor = vec4(1.0, 1.0 - val, 1.0 - val, 1.0);
    } else {
      fragmentColor = vec4(1.0 + val, 1.0 + val, 1.0, 1.0);
    }

    drawVectorField(baseTex, wallTex, cellsPerArrow, displayVectorField);
  }
  drawCursor(cursor, view);
}