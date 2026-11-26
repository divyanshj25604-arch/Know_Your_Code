from django.http import HttpResponse
from django.views import View
from .models import Question


def index(request):
    latest = Question.objects.order_by("-id")[:5]
    return HttpResponse(", ".join(q.question_text for q in latest))


def archive(request, year):
    return HttpResponse(year)


class DetailView(View):
    def get(self, request, question_id):
        q = Question.objects.get(pk=question_id)
        return HttpResponse(q.recent())
