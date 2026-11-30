/** Optional offscreen WebGL2 layer; the public canvas stays 2D for snapshots. */
export function createWebGLRenderer(document, onLost = () => {}) {
  if (!document?.createElement) return null
  let canvas, gl, program, buffer, vao
  const shaders = []
  let lost = false, disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    canvas?.removeEventListener('webglcontextlost', contextLost)
    if (gl) {
      if (buffer) gl.deleteBuffer(buffer)
      if (vao) gl.deleteVertexArray(vao)
      if (program) gl.deleteProgram(program)
      for (const shader of shaders) gl.deleteShader(shader)
    }
  }
  const contextLost = event => { event.preventDefault(); lost = true; onLost() }
  try {
    canvas = document.createElement('canvas')
    gl = canvas.getContext('webgl2', { alpha: true, antialias: false, preserveDrawingBuffer: true })
    if (!gl) return null
    const compile = (type, source) => {
      const shader = gl.createShader(type)
      shaders.push(shader); gl.shaderSource(shader, source); gl.compileShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error('graph shader compilation failed')
      return shader
    }
    const vertex = compile(gl.VERTEX_SHADER, `#version 300 es
      in vec2 position; in float radius; in vec4 color;
      uniform vec2 resolution; uniform float ratio; out vec4 tint;
      void main(){vec2 p=position/resolution*2.0-1.0;gl_Position=vec4(p.x,-p.y,0,1);gl_PointSize=radius*ratio*2.0;tint=color;}`)
    const fragment = compile(gl.FRAGMENT_SHADER, `#version 300 es
      precision mediump float; in vec4 tint; out vec4 outputColor;
      void main(){if(distance(gl_PointCoord,vec2(0.5))>0.5)discard;outputColor=tint;}`)
    program = gl.createProgram(); gl.attachShader(program, vertex); gl.attachShader(program, fragment); gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('graph shader linking failed')
    buffer = gl.createBuffer(); vao = gl.createVertexArray()
    gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    for (const [name, count, offset] of [['position', 2, 0], ['radius', 1, 8], ['color', 4, 12]]) {
      const location = gl.getAttribLocation(program, name)
      gl.enableVertexAttribArray(location); gl.vertexAttribPointer(location, count, gl.FLOAT, false, 28, offset); gl.vertexAttribDivisor(location, 1)
    }
    const resolution = gl.getUniformLocation(program, 'resolution'), ratioLocation = gl.getUniformLocation(program, 'ratio')
    canvas.addEventListener('webglcontextlost', contextLost)
    let data = new Float32Array(0)
    return {
      draw(points, width, height, ratio, colorOf, faded) {
        if (lost || disposed) return null
        try {
          const needed = points.length * 7
          if (data.length < needed) data = new Float32Array(Math.max(needed, data.length * 2))
          points.forEach((point, i) => {
            const color = Number.parseInt(colorOf(point.node).slice(1), 16), at = i * 7
            data[at] = point.x; data[at + 1] = point.y; data[at + 2] = point.r
            data[at + 3] = (color >>> 16 & 255) / 255; data[at + 4] = (color >>> 8 & 255) / 255
            data[at + 5] = (color & 255) / 255; data[at + 6] = faded(point.node) ? .22 : 1
          })
          const w = Math.max(1, Math.round(width * ratio)), h = Math.max(1, Math.round(height * ratio))
          if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
          gl.viewport(0, 0, w, h); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT)
          gl.useProgram(program); gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
          gl.bufferData(gl.ARRAY_BUFFER, data.subarray(0, needed), gl.DYNAMIC_DRAW)
          gl.uniform2f(resolution, width, height); gl.uniform1f(ratioLocation, ratio)
          gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
          gl.drawArraysInstanced(gl.POINTS, 0, 1, points.length)
          if (gl.getError() !== gl.NO_ERROR) { lost = true; onLost(); return null }
          return canvas
        } catch { lost = true; onLost(); return null }
      },
      dispose,
    }
  } catch { dispose(); return null }
}
