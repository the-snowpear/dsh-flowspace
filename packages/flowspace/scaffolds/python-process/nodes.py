def run(request, ctx):
    text = request["inputs"].get("in", "world")
    return {"outputs": {"out": request["config"]["prefix"] + text}}


NODES = {"python-process/step": {"run": run}}
