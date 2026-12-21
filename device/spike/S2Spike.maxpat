{
	"patcher": {
		"fileversion": 1,
		"appversion": {
			"major": 9,
			"minor": 1,
			"revision": 5,
			"architecture": "x64",
			"modernui": 1
		},
		"classnamespace": "box",
		"rect": [
			100.0,
			100.0,
			640.0,
			480.0
		],
		"openrect": [
			0.0,
			0.0,
			300.0,
			169.0
		],
		"openinpresentation": 1,
		"default_fontsize": 10.0,
		"default_fontface": 0,
		"default_fontname": "Arial Bold",
		"gridonopen": 1,
		"gridsize": [
			8.0,
			8.0
		],
		"devicewidth": 300.0,
		"description": "crate-capture spike S2: Live insert + warp probe",
		"boxes": [
			{
				"box": {
					"id": "obj-in",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 2,
					"patching_rect": [
						20,
						20,
						53,
						22
					],
					"outlettype": [
						"signal",
						"signal"
					],
					"text": "plugin~"
				}
			},
			{
				"box": {
					"id": "obj-out",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 2,
					"patching_rect": [
						20,
						400,
						53,
						22
					],
					"outlettype": [
						"signal",
						"signal"
					],
					"text": "plugout~"
				}
			},
			{
				"box": {
					"id": "obj-dev",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 3,
					"patching_rect": [
						120,
						20,
						85,
						22
					],
					"outlettype": [
						"bang",
						"int",
						"int"
					],
					"text": "live.thisdevice"
				}
			},
			{
				"box": {
					"id": "obj-msg-ready",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						120,
						50,
						70,
						22
					],
					"outlettype": [
						""
					],
					"text": "loadready"
				}
			},
			{
				"box": {
					"id": "obj-udpin",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						260,
						20,
						110,
						22
					],
					"outlettype": [
						""
					],
					"text": "udpreceive 47011"
				}
			},
			{
				"box": {
					"id": "obj-route",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 3,
					"patching_rect": [
						260,
						50,
						90,
						22
					],
					"outlettype": [
						"",
						"",
						""
					],
					"text": "route /v8 /js"
				}
			},
			{
				"box": {
					"id": "obj-b-v8",
					"maxclass": "button",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						20,
						90,
						24,
						24
					],
					"outlettype": [
						"bang"
					],
					"presentation": 1,
					"presentation_rect": [
						8,
						8,
						24,
						24
					],
					"parameter_enable": 0
				}
			},
			{
				"box": {
					"id": "obj-l-v8",
					"maxclass": "comment",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						48,
						92,
						120,
						20
					],
					"text": "Self-test (v8)",
					"presentation": 1,
					"presentation_rect": [
						36,
						10,
						110,
						20
					]
				}
			},
			{
				"box": {
					"id": "obj-b-js",
					"maxclass": "button",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						20,
						130,
						24,
						24
					],
					"outlettype": [
						"bang"
					],
					"presentation": 1,
					"presentation_rect": [
						8,
						40,
						24,
						24
					],
					"parameter_enable": 0
				}
			},
			{
				"box": {
					"id": "obj-l-js",
					"maxclass": "comment",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						48,
						132,
						120,
						20
					],
					"text": "Self-test (legacy js)",
					"presentation": 1,
					"presentation_rect": [
						36,
						42,
						130,
						20
					]
				}
			},
			{
				"box": {
					"id": "obj-l-info",
					"maxclass": "comment",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						20,
						360,
						300,
						20
					],
					"text": "S2 spike: results -> Max console + s2-results.log ; UDP in 47011 out 47012",
					"presentation": 1,
					"presentation_rect": [
						8,
						72,
						280,
						34
					],
					"linecount": 2
				}
			},
			{
				"box": {
					"id": "obj-m-st-v8",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						20,
						170,
						60,
						22
					],
					"outlettype": [
						""
					],
					"text": "selftest"
				}
			},
			{
				"box": {
					"id": "obj-m-st-js",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						100,
						170,
						60,
						22
					],
					"outlettype": [
						""
					],
					"text": "selftest"
				}
			},
			{
				"box": {
					"id": "obj-v8",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						20,
						230,
						110,
						22
					],
					"outlettype": [
						""
					],
					"text": "v8 insert.js v8"
				}
			},
			{
				"box": {
					"id": "obj-js",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						200,
						230,
						110,
						22
					],
					"outlettype": [
						""
					],
					"text": "js insert.js js"
				}
			},
			{
				"box": {
					"id": "obj-print",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						20,
						300,
						60,
						22
					],
					"text": "print S2"
				}
			},
			{
				"box": {
					"id": "obj-udpout",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						120,
						300,
						150,
						22
					],
					"text": "udpsend 127.0.0.1 47012"
				}
			}
		],
		"lines": [
			{
				"patchline": {
					"source": [
						"obj-in",
						0
					],
					"destination": [
						"obj-out",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-in",
						1
					],
					"destination": [
						"obj-out",
						1
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-dev",
						0
					],
					"destination": [
						"obj-msg-ready",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-msg-ready",
						0
					],
					"destination": [
						"obj-v8",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-msg-ready",
						0
					],
					"destination": [
						"obj-js",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-udpin",
						0
					],
					"destination": [
						"obj-route",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-route",
						0
					],
					"destination": [
						"obj-v8",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-route",
						1
					],
					"destination": [
						"obj-js",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-b-v8",
						0
					],
					"destination": [
						"obj-m-st-v8",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-b-js",
						0
					],
					"destination": [
						"obj-m-st-js",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-m-st-v8",
						0
					],
					"destination": [
						"obj-v8",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-m-st-js",
						0
					],
					"destination": [
						"obj-js",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-v8",
						0
					],
					"destination": [
						"obj-print",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-v8",
						0
					],
					"destination": [
						"obj-udpout",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-js",
						0
					],
					"destination": [
						"obj-print",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"obj-js",
						0
					],
					"destination": [
						"obj-udpout",
						0
					]
				}
			}
		],
		"dependency_cache": [
			{
				"name": "insert.js",
				"bootpath": ".",
				"type": "TEXT",
				"implicit": 1
			}
		],
		"latency": 0,
		"project": {
			"version": 1,
			"contents": {
				"patchers": {}
			},
			"amxdtype": 1633771873,
			"readonly": 0,
			"devpathtype": 0,
			"devpath": ".",
			"sortmode": 0,
			"viewmode": 0
		},
		"autosave": 0
	}
}
