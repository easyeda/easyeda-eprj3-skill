"""Bounded offline adapter; emits candidates and never opens an EDA project."""
import importlib.util
import json
import os
import sys

source = os.path.join(os.path.dirname(__file__), 'router.py')
spec = importlib.util.spec_from_file_location('liangshun_router', source)
router = importlib.util.module_from_spec(spec)
spec.loader.exec_module(router)
request = json.load(sys.stdin)
model, config = request['model'], request['config']
grid = router.Grid(model, config, request['gridMil'])
for index, line in enumerate(model.get('tracks', [])):
    grid.mark_path(1 + index, {line['layerId']: router._segment_cells(grid, line)}, line['w'], config['via_clr'])
for index, via in enumerate(model.get('vias', [])):
    grid.mark_via(20000 + index, via['x'], via['y'], config['via_clr'])
results = []
for index, net in enumerate(request['nets']):
    pads = [pad for pad in model['pads'] if pad['net'] == net]
    result, reason, conflict = router.route_net(grid, net, pads, config, 40000 + index,
                                              config['classes'][net], (), net)
    results.append({'net': net, 'result': result, 'reason': reason, 'conflicted': conflict})
json.dump({'results': results}, sys.stdout)
