// Compiled programs by their text, shared by every range of frames. Compiling starts ahead of need and the driver works
// beside us (KHR_parallel_shader_compile); only a program needed at once is waited for.
export const COVER_VS = `#version 300 es
out vec2 v_uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  v_uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

export class Program {
	private ready = false;
	private readonly at = new Map<string, WebGLUniformLocation | null>();
	private readonly shaders: WebGLShader[];

	constructor(
		private readonly gl: WebGL2RenderingContext,
		readonly id: WebGLProgram,
		shaders: WebGLShader[],
	) {
		this.shaders = shaders;
	}

	/** Makes it current; an error names what the driver did not like. */
	use(label: string): void {
		const { gl, id } = this;
		if (!this.ready) {
			if (!gl.getProgramParameter(id, gl.LINK_STATUS) && !gl.isContextLost()) {
				const log = [...this.shaders.map((s) => gl.getShaderInfoLog(s)), gl.getProgramInfoLog(id)];
				throw new Error(`${label}: ${log.filter(Boolean).join('\n').slice(0, 1000)}`);
			}
			for (const s of this.shaders) gl.deleteShader(s);
			this.ready = true;
		}
		gl.useProgram(id);
	}

	location(name: string): WebGLUniformLocation | null {
		let l = this.at.get(name);
		if (l === undefined) {
			l = this.gl.getUniformLocation(this.id, name);
			this.at.set(name, l);
		}
		return l;
	}
}

export class Programs {
	private readonly byText = new Map<string, Program>();

	constructor(private readonly gl: WebGL2RenderingContext) {
		gl.getExtension('KHR_parallel_shader_compile');
	}

	get(fragment: string, vertex = COVER_VS): Program {
		const key = `${fragment}\0${vertex}`;
		let p = this.byText.get(key);
		if (p) return p;
		const { gl } = this;
		const id = gl.createProgram()!;
		const shaders = (
			[
				[gl.VERTEX_SHADER, vertex],
				[gl.FRAGMENT_SHADER, fragment],
			] as const
		).map(([kind, text]) => {
			const s = gl.createShader(kind)!;
			gl.shaderSource(s, text);
			gl.compileShader(s);
			gl.attachShader(id, s);
			return s;
		});
		gl.linkProgram(id);
		p = new Program(gl, id, shaders);
		this.byText.set(key, p);
		return p;
	}
}
